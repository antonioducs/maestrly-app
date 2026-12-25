package expo.modules.maestrlypinnedtransport

import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.IOException
import java.net.ConnectException
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

private const val IDENTITY_CHANGED_MARKER = "IDENTITY_CHANGED"

private fun sha256Hex(bytes: ByteArray): String {
  val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
  return digest.joinToString("") { "%02x".format(it.toInt() and 0xff) }
}

private fun buildPinnedClient(
  pin: String?,
  connectTimeoutMs: Long,
  readTimeoutMs: Long,
  observedFingerprint: AtomicReference<String>,
  identityChanged: AtomicBoolean
): OkHttpClient {
  val normalizedPin = pin?.replace(":", "")?.lowercase()?.takeIf { it.isNotEmpty() }
  val trustManager = object : X509TrustManager {
    override fun checkClientTrusted(chain: Array<X509Certificate>?, authType: String?) = Unit
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    override fun checkServerTrusted(chain: Array<X509Certificate>?, authType: String?) {
      if (chain.isNullOrEmpty()) throw CertificateException("Empty server certificate chain")
      val actual = sha256Hex(chain[0].encoded)
      observedFingerprint.set(actual)
      if (normalizedPin != null && actual != normalizedPin) {
        identityChanged.set(true)
        throw CertificateException(IDENTITY_CHANGED_MARKER)
      }
    }
  }
  val sslContext = SSLContext.getInstance("TLS")
  sslContext.init(null, arrayOf<TrustManager>(trustManager), SecureRandom())
  val verifier = HostnameVerifier { _, _ -> true }
  return OkHttpClient.Builder()
    .sslSocketFactory(sslContext.socketFactory, trustManager)
    .hostnameVerifier(verifier)
    .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
    .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
    .writeTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
    .build()
}

private fun buildRequest(url: String, method: String, headers: Map<String, String>, body: String?): Request {
  val builder = Request.Builder().url(url)
  for ((key, value) in headers) builder.header(key, value)
  val upper = method.uppercase()
  val contentType = headers.entries.firstOrNull { it.key.equals("content-type", ignoreCase = true) }?.value
    ?: "application/json; charset=utf-8"
  val requestBody = when {
    body != null -> body.toRequestBody(contentType.toMediaTypeOrNull())
    upper == "POST" || upper == "PUT" || upper == "PATCH" -> ByteArray(0).toRequestBody(null)
    else -> null
  }
  builder.method(upper, requestBody)
  return builder.build()
}

private fun errorCodeFor(error: Throwable, identityChanged: AtomicBoolean): String {
  if (identityChanged.get()) return IDENTITY_CHANGED_MARKER
  if (error is ConnectException) return "REFUSED"
  if (error is java.net.SocketTimeoutException) return "TIMEOUT"
  return "NETWORK"
}

class MaestrlyPinnedTransportModule : Module() {
  private val executor = Executors.newCachedThreadPool()
  private val streams = ConcurrentHashMap<String, Call>()
  private val sockets = ConcurrentHashMap<String, WebSocket>()

  private fun safeSendEvent(name: String, body: Map<String, Any?>) {
    try {
      sendEvent(name, body)
    } catch (_: Throwable) {
      // Module may already be torn down.
    }
  }

  override fun definition() = ModuleDefinition {
    Name("MaestrlyPinnedTransport")

    Events("streamOpen", "streamData", "streamEnd", "wsOpen", "wsMessage", "wsClose", "wsError")

    OnDestroy {
      for (call in streams.values) call.cancel()
      streams.clear()
      for (ws in sockets.values) ws.close(1001, "destroyed")
      sockets.clear()
      executor.shutdownNow()
    }

    AsyncFunction("request") { options: Map<String, Any?>, promise: Promise ->
      val url = options["url"] as? String
      if (url.isNullOrBlank()) {
        promise.reject("INVALID_URL", "Invalid URL", null)
        return@AsyncFunction
      }
      val method = (options["method"] as? String) ?: "GET"
      @Suppress("UNCHECKED_CAST")
      val headers = (options["headers"] as? Map<String, String>) ?: emptyMap()
      val body = options["body"] as? String
      val pin = options["pin"] as? String
      val timeoutMs = (options["timeoutMs"] as? Number)?.toLong() ?: 15_000L

      executor.execute {
        val observedFp = AtomicReference("")
        val identityChanged = AtomicBoolean(false)
        try {
          val client = buildPinnedClient(pin, timeoutMs, timeoutMs, observedFp, identityChanged)
          val request = buildRequest(url, method, headers, body)
          client.newCall(request).execute().use { response ->
            val responseHeaders = mutableMapOf<String, String>()
            for (name in response.headers.names()) {
              responseHeaders[name.lowercase()] = response.headers.values(name).joinToString(", ")
            }
            val responseBody = response.body?.string() ?: ""
            promise.resolve(
              mapOf(
                "status" to response.code,
                "headers" to responseHeaders,
                "body" to responseBody,
                "fingerprint" to observedFp.get()
              )
            )
          }
        } catch (error: Throwable) {
          val code = errorCodeFor(error, identityChanged)
          promise.reject(code, error.message ?: "Request failed", null)
        }
      }
    }

    Function("openStream") { id: String, options: Map<String, Any?> ->
      val url = options["url"] as? String
      if (url.isNullOrBlank()) {
        safeSendEvent("streamEnd", mapOf("id" to id, "code" to "INVALID_URL", "error" to "Invalid URL"))
        return@Function
      }
      @Suppress("UNCHECKED_CAST")
      val headers = (options["headers"] as? Map<String, String>) ?: emptyMap()
      val pin = options["pin"] as? String
      val timeoutMs = (options["timeoutMs"] as? Number)?.toLong() ?: 15_000L

      streams.remove(id)?.cancel()
      executor.execute {
        val observedFp = AtomicReference("")
        val identityChanged = AtomicBoolean(false)
        try {
          val client = buildPinnedClient(pin, timeoutMs, 0L, observedFp, identityChanged)
          val request = buildRequest(url, "GET", headers, null)
          val call = client.newCall(request)
          streams[id] = call
          call.execute().use { response ->
            safeSendEvent(
              "streamOpen",
              mapOf("id" to id, "status" to response.code, "fingerprint" to observedFp.get())
            )
            if (response.code == 200) {
              val stream = response.body?.byteStream()
              if (stream != null) {
                val buf = ByteArray(8192)
                while (!call.isCanceled()) {
                  val read = stream.read(buf)
                  if (read <= 0) break
                  val chunk = Base64.encodeToString(buf, 0, read, Base64.NO_WRAP)
                  safeSendEvent("streamData", mapOf("id" to id, "chunk" to chunk))
                }
              }
            }
          }
          streams.remove(id)
          safeSendEvent("streamEnd", mapOf("id" to id))
        } catch (error: Throwable) {
          streams.remove(id)
          val code = errorCodeFor(error, identityChanged)
          safeSendEvent(
            "streamEnd",
            mapOf("id" to id, "code" to code, "error" to (error.message ?: "Stream ended"))
          )
        }
      }
    }

    Function("closeStream") { id: String ->
      streams.remove(id)?.cancel()
    }

    Function("openSocket") { id: String, options: Map<String, Any?> ->
      val url = options["url"] as? String
      if (url.isNullOrBlank()) {
        safeSendEvent("wsError", mapOf("id" to id, "code" to "INVALID_URL", "message" to "Invalid WebSocket URL"))
        safeSendEvent("wsClose", mapOf("id" to id, "code" to 1006, "reason" to "invalid-url"))
        return@Function
      }
      @Suppress("UNCHECKED_CAST")
      val headers = (options["headers"] as? Map<String, String>) ?: emptyMap()
      val pin = options["pin"] as? String

      sockets.remove(id)?.close(1000, "replaced")
      val observedFp = AtomicReference("")
      val identityChanged = AtomicBoolean(false)
      try {
        val client = buildPinnedClient(pin, 15_000L, 0L, observedFp, identityChanged)
        val request = buildRequest(url, "GET", headers, null)
        val ws = client.newWebSocket(
          request,
          object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
              safeSendEvent("wsOpen", mapOf("id" to id, "fingerprint" to observedFp.get()))
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
              safeSendEvent("wsMessage", mapOf("id" to id, "data" to text))
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
              webSocket.close(code, reason)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
              sockets.remove(id)
              safeSendEvent("wsClose", mapOf("id" to id, "code" to code, "reason" to reason))
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
              sockets.remove(id)
              val code = if (response?.code == 401) "UNAUTHORIZED" else errorCodeFor(t, identityChanged)
              val closeCode = if (response?.code == 401) 4401 else 1006
              safeSendEvent("wsError", mapOf("id" to id, "code" to code, "message" to (t.message ?: "WebSocket failed")))
              safeSendEvent("wsClose", mapOf("id" to id, "code" to closeCode, "reason" to (t.message ?: "failed")))
            }
          }
        )
        sockets[id] = ws
      } catch (error: Throwable) {
        val code = errorCodeFor(error, identityChanged)
        safeSendEvent("wsError", mapOf("id" to id, "code" to code, "message" to (error.message ?: "WebSocket failed")))
        safeSendEvent("wsClose", mapOf("id" to id, "code" to 1006, "reason" to (error.message ?: "failed")))
      }
    }

    Function("sendSocket") { id: String, data: String ->
      sockets[id]?.send(data)
    }

    Function("closeSocket") { id: String, code: Int?, reason: String? ->
      val ws = sockets.remove(id)
      ws?.close(code ?: 1000, reason ?: "")
    }
  }
}
