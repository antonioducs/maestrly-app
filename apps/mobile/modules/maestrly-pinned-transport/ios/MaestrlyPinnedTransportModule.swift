import CommonCrypto
import ExpoModulesCore
import Foundation
import Network
import Security

private func sha256Hex(_ data: Data) -> String {
  var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
  data.withUnsafeBytes { bytes in
    _ = CC_SHA256(bytes.baseAddress, CC_LONG(data.count), &digest)
  }
  return digest.map { String(format: "%02x", $0) }.joined()
}

private final class PinVerificationState {
  var fingerprint: String = ""
  var identityChanged: Bool = false
}

private func leafFingerprint(from trust: sec_trust_t) -> String? {
  let secTrust = sec_trust_copy_ref(trust).takeRetainedValue()
  guard let chain = SecTrustCopyCertificateChain(secTrust) as? [SecCertificate],
        let leaf = chain.first else {
    return nil
  }
  let der = SecCertificateCopyData(leaf) as Data
  return sha256Hex(der)
}

private func makeTlsParameters(
  pin: String?,
  queue: DispatchQueue,
  state: PinVerificationState
) -> NWParameters {
  let tlsOptions = NWProtocolTLS.Options()
  sec_protocol_options_set_min_tls_protocol_version(tlsOptions.securityProtocolOptions, .TLSv12)
  let expectedPin = pin?.replacingOccurrences(of: ":", with: "").lowercased()
  sec_protocol_options_set_verify_block(
    tlsOptions.securityProtocolOptions,
    { _, trust, verifyComplete in
      guard let actual = leafFingerprint(from: trust) else {
        verifyComplete(false)
        return
      }
      state.fingerprint = actual
      if let expected = expectedPin, !expected.isEmpty {
        if actual == expected {
          verifyComplete(true)
        } else {
          state.identityChanged = true
          verifyComplete(false)
        }
      } else {
        verifyComplete(true)
      }
    },
    queue
  )
  return NWParameters(tls: tlsOptions)
}

/// Incrementally decodes HTTP/1.1 `Transfer-Encoding: chunked` payloads.
private final class ChunkedDecoder {
  private var buffer = Data()
  private var expectedSize: Int? = nil
  private(set) var done = false

  func push(_ data: Data) throws -> Data {
    if done { return Data() }
    buffer.append(data)
    var output = Data()
    let crlf = Data([0x0d, 0x0a])

    while !done {
      if let size = expectedSize {
        if buffer.count < size + 2 { break }
        output.append(buffer.prefix(size))
        buffer.removeFirst(size + 2)
        expectedSize = nil
      } else {
        guard let range = buffer.range(of: crlf) else { break }
        let lineData = buffer.subdata(in: 0..<range.lowerBound)
        buffer.removeSubrange(0..<range.upperBound)
        let line = String(decoding: lineData, as: UTF8.self)
          .split(separator: ";", maxSplits: 1)
          .first?
          .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard let size = Int(line, radix: 16), size >= 0 else {
          throw NSError(domain: "MaestrlyPinnedTransport", code: -2, userInfo: [NSLocalizedDescriptionKey: "Invalid chunk size"])
        }
        if size == 0 {
          done = true
          break
        }
        expectedSize = size
      }
    }
    return output
  }
}

private func formatHostHeader(host: String, port: Int) -> String {
  let bracketed = host.contains(":") ? "[\(host)]" : host
  return port == 443 ? bracketed : "\(bracketed):\(port)"
}

private func buildHttpRequestBytes(
  method: String,
  url: URL,
  headers: [String: String],
  body: String?,
  keepAlive: Bool
) -> Data {
  let host = url.host ?? ""
  let port = url.port ?? 443
  var path = url.path.isEmpty ? "/" : url.path
  if let query = url.query, !query.isEmpty {
    path += "?\(query)"
  }
  let bodyData = body.map { Data($0.utf8) }
  var lines = [
    "\(method.uppercased()) \(path) HTTP/1.1",
    "Host: \(formatHostHeader(host: host, port: port))",
    "Connection: \(keepAlive ? "keep-alive" : "close")",
  ]
  for (key, value) in headers {
    let lower = key.lowercased()
    if lower == "host" || lower == "content-length" || lower == "connection" { continue }
    let cleanKey = key.replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
    let cleanVal = value.replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
    lines.append("\(cleanKey): \(cleanVal)")
  }
  if let bodyData = bodyData {
    lines.append("Content-Length: \(bodyData.count)")
  }
  var raw = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
  if let bodyData = bodyData {
    raw.append(bodyData)
  }
  return raw
}

private func parseResponseHead(_ headData: Data) -> (status: Int, headers: [String: String])? {
  let text = String(decoding: headData, as: UTF8.self)
  let lines = text.components(separatedBy: "\r\n")
  guard let statusLine = lines.first else { return nil }
  let parts = statusLine.split(separator: " ", maxSplits: 2)
  guard parts.count >= 2, let status = Int(parts[1]) else { return nil }
  var headers: [String: String] = [:]
  for line in lines.dropFirst() {
    guard let colon = line.firstIndex(of: ":") else { continue }
    let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
    let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    if let existing = headers[name] {
      headers[name] = "\(existing), \(value)"
    } else {
      headers[name] = value
    }
  }
  return (status, headers)
}

private final class PinnedHttpTask {
  private let queue: DispatchQueue
  private let connection: NWConnection
  private let pinState: PinVerificationState
  private let requestBytes: Data
  private let isStream: Bool
  private let onHead: ((Int, [String: String], String) -> Void)?
  private let onChunk: ((String) -> Void)?
  private let onComplete: ((Result<[String: Any], NSError>) -> Void)?
  private var timeoutWork: DispatchWorkItem?
  private var headerBuffer = Data()
  private var headersParsed = false
  private var statusCode = 0
  private var responseHeaders: [String: String] = [:]
  private var isChunked = false
  private var contentLength: Int? = nil
  private var chunkedDecoder = ChunkedDecoder()
  private var bodyBuffer = Data()
  private var finished = false

  init(
    url: URL,
    method: String,
    headers: [String: String],
    body: String?,
    pin: String?,
    timeoutMs: Int,
    isStream: Bool,
    onHead: ((Int, [String: String], String) -> Void)? = nil,
    onChunk: ((String) -> Void)? = nil,
    onComplete: ((Result<[String: Any], NSError>) -> Void)? = nil
  ) throws {
    guard let host = url.host, !host.isEmpty else {
      throw NSError(domain: "MaestrlyPinnedTransport", code: -1, userInfo: [NSLocalizedDescriptionKey: "Invalid URL host"])
    }
    let portNum = url.port ?? 443
    guard portNum >= 1 && portNum <= 65535, let nwPort = NWEndpoint.Port(rawValue: UInt16(portNum)) else {
      throw NSError(domain: "MaestrlyPinnedTransport", code: -1, userInfo: [NSLocalizedDescriptionKey: "Invalid URL port"])
    }
    self.queue = DispatchQueue(label: "io.maestrly.pinned.http.\(UUID().uuidString)")
    self.pinState = PinVerificationState()
    self.isStream = isStream
    self.onHead = onHead
    self.onChunk = onChunk
    self.onComplete = onComplete
    self.requestBytes = buildHttpRequestBytes(method: method, url: url, headers: headers, body: body, keepAlive: isStream)
    let parameters = makeTlsParameters(pin: pin, queue: queue, state: pinState)
    self.connection = NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: parameters)

    if timeoutMs > 0 {
      let work = DispatchWorkItem { [weak self] in
        self?.finishWithError(code: "TIMEOUT", message: "Request timed out")
      }
      self.timeoutWork = work
      queue.asyncAfter(deadline: .now() + .milliseconds(timeoutMs), execute: work)
    }
  }

  func start() {
    connection.stateUpdateHandler = { [weak self] state in
      guard let self = self, !self.finished else { return }
      switch state {
      case .ready:
        self.sendRequest()
      case .failed(let error):
        if self.pinState.identityChanged {
          self.finishWithError(code: "IDENTITY_CHANGED", message: "The computer identity changed.")
        } else {
          self.finishWithError(code: "NETWORK", message: error.localizedDescription)
        }
      case .waiting(let error):
        if self.pinState.identityChanged {
          self.finishWithError(code: "IDENTITY_CHANGED", message: "The computer identity changed.")
        } else if case .posix(let posix) = error, posix == .ECONNREFUSED {
          self.finishWithError(code: "REFUSED", message: "Connection refused.")
        }
      case .cancelled:
        if !self.finished {
          self.finishWithError(code: "CANCELLED", message: "Request cancelled.")
        }
      default:
        break
      }
    }
    connection.start(queue: queue)
  }

  func cancel() {
    queue.async { [weak self] in
      guard let self = self, !self.finished else { return }
      self.finished = true
      self.timeoutWork?.cancel()
      self.timeoutWork = nil
      self.connection.cancel()
      if self.isStream {
        self.onComplete?(.success([:]))
      }
    }
  }

  private func sendRequest() {
    connection.send(content: requestBytes, completion: .contentProcessed { [weak self] error in
      guard let self = self, !self.finished else { return }
      if let error = error {
        self.finishWithError(code: "NETWORK", message: error.localizedDescription)
        return
      }
      self.receiveLoop()
    })
  }

  private func receiveLoop() {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
      guard let self = self, !self.finished else { return }
      if let data = data, !data.isEmpty {
        do {
          try self.handleIncoming(data)
        } catch {
          self.finishWithError(code: "BAD_RESPONSE", message: error.localizedDescription)
          return
        }
      }
      if self.finished { return }
      if let error = error {
        if self.headersParsed && self.isStream {
          self.finishWithError(code: "NETWORK", message: error.localizedDescription)
        } else if self.headersParsed && !self.isStream && !self.isChunked && self.contentLength == nil {
          self.finishSuccess()
        } else {
          self.finishWithError(code: "NETWORK", message: error.localizedDescription)
        }
        return
      }
      if isComplete {
        if self.headersParsed {
          self.finishSuccess()
        } else {
          self.finishWithError(code: "NETWORK", message: "Connection closed before response headers")
        }
        return
      }
      self.receiveLoop()
    }
  }

  private func handleIncoming(_ chunk: Data) throws {
    var payload = chunk
    if !headersParsed {
      headerBuffer.append(chunk)
      let separator = Data([0x0d, 0x0a, 0x0d, 0x0a])
      guard let range = headerBuffer.range(of: separator) else {
        if headerBuffer.count > 64 * 1024 {
          throw NSError(domain: "MaestrlyPinnedTransport", code: -2, userInfo: [NSLocalizedDescriptionKey: "Response headers too large"])
        }
        return
      }
      let headData = headerBuffer.subdata(in: 0..<range.lowerBound)
      payload = headerBuffer.subdata(in: range.upperBound..<headerBuffer.count)
      headerBuffer.removeAll(keepingCapacity: false)
      guard let parsed = parseResponseHead(headData) else {
        throw NSError(domain: "MaestrlyPinnedTransport", code: -2, userInfo: [NSLocalizedDescriptionKey: "Invalid HTTP response"])
      }
      headersParsed = true
      statusCode = parsed.status
      responseHeaders = parsed.headers
      let transfer = (responseHeaders["transfer-encoding"] ?? "").lowercased()
      isChunked = transfer.contains("chunked")
      if !isChunked, let cl = responseHeaders["content-length"], let len = Int(cl), len >= 0 {
        contentLength = len
      }
      if isStream {
        timeoutWork?.cancel()
        timeoutWork = nil
        onHead?(statusCode, responseHeaders, pinState.fingerprint)
        if statusCode != 200 {
          finishSuccess()
          return
        }
      }
      if statusCode == 204 || statusCode == 304 {
        finishSuccess()
        return
      }
    }

    if !payload.isEmpty {
      let decoded = isChunked ? try chunkedDecoder.push(payload) : payload
      if isStream {
        if !decoded.isEmpty {
          onChunk?(decoded.base64EncodedString())
        }
      } else {
        bodyBuffer.append(decoded)
      }
    }

    if isChunked && chunkedDecoder.done {
      finishSuccess()
    } else if let expected = contentLength, !isStream, bodyBuffer.count >= expected {
      if bodyBuffer.count > expected {
        bodyBuffer = bodyBuffer.prefix(expected)
      }
      finishSuccess()
    }
  }

  private func finishSuccess() {
    guard !finished else { return }
    finished = true
    timeoutWork?.cancel()
    timeoutWork = nil
    connection.cancel()
    if isStream {
      onComplete?(.success([:]))
    } else {
      onComplete?(.success([
        "status": statusCode,
        "headers": responseHeaders,
        "body": String(decoding: bodyBuffer, as: UTF8.self),
        "fingerprint": pinState.fingerprint,
      ]))
    }
  }

  private func finishWithError(code: String, message: String) {
    guard !finished else { return }
    finished = true
    timeoutWork?.cancel()
    timeoutWork = nil
    connection.cancel()
    onComplete?(.failure(NSError(
      domain: "MaestrlyPinnedTransport",
      code: -1,
      userInfo: [NSLocalizedDescriptionKey: message, "code": code]
    )))
  }
}

private final class PinnedWebSocketTask {
  private let id: String
  private let queue: DispatchQueue
  private let connection: NWConnection
  private let pinState: PinVerificationState
  private let emit: (String, [String: Any]) -> Void
  private var closed = false
  private var opened = false

  init(
    id: String,
    url: URL,
    headers: [String: String],
    pin: String?,
    emit: @escaping (String, [String: Any]) -> Void
  ) {
    self.id = id
    self.queue = DispatchQueue(label: "io.maestrly.pinned.ws.\(id)")
    self.pinState = PinVerificationState()
    self.emit = emit
    let parameters = makeTlsParameters(pin: pin, queue: queue, state: pinState)
    let wsOptions = NWProtocolWebSocket.Options()
    wsOptions.maximumMessageSize = 64 * 1024 * 1024
    wsOptions.autoReplyPing = true
    if !headers.isEmpty {
      wsOptions.setAdditionalHeaders(headers.map { ($0.key, $0.value) })
    }
    parameters.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
    self.connection = NWConnection(to: .url(url), using: parameters)
  }

  func start() {
    connection.stateUpdateHandler = { [weak self] state in
      guard let self = self, !self.closed else { return }
      switch state {
      case .ready:
        guard !self.opened else { return }
        self.opened = true
        self.emit("wsOpen", ["id": self.id, "fingerprint": self.pinState.fingerprint])
        self.receiveLoop()
      case .failed(let error):
        if self.pinState.identityChanged {
          self.emit("wsError", ["id": self.id, "code": "IDENTITY_CHANGED", "message": "The computer identity changed."])
          self.finishClose(code: 1006, reason: "identity-changed")
        } else {
          self.emit("wsError", ["id": self.id, "code": "NETWORK", "message": error.localizedDescription])
          self.finishClose(code: 1006, reason: error.localizedDescription)
        }
      case .waiting(let error):
        if self.pinState.identityChanged {
          self.emit("wsError", ["id": self.id, "code": "IDENTITY_CHANGED", "message": "The computer identity changed."])
          self.finishClose(code: 1006, reason: "identity-changed")
        } else if case .posix(let posix) = error, posix == .ECONNREFUSED {
          self.emit("wsError", ["id": self.id, "code": "REFUSED", "message": "Connection refused."])
          self.finishClose(code: 1006, reason: "connection-refused")
        }
      case .cancelled:
        self.finishClose(code: 1006, reason: "cancelled")
      default:
        break
      }
    }
    connection.start(queue: queue)
  }

  func send(text: String) {
    queue.async { [weak self] in
      guard let self = self, !self.closed, self.opened else { return }
      let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
      let context = NWConnection.ContentContext(identifier: "ws-text", metadata: [metadata])
      self.connection.send(content: Data(text.utf8), contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
        guard let self = self, let error = error, !self.closed else { return }
        self.emit("wsError", ["id": self.id, "code": "NETWORK", "message": error.localizedDescription])
        self.finishClose(code: 1006, reason: error.localizedDescription)
      })
    }
  }

  func close(code: Int, reason: String) {
    queue.async { [weak self] in
      guard let self = self, !self.closed else { return }
      if self.opened {
        let metadata = NWProtocolWebSocket.Metadata(opcode: .close)
        if let raw = UInt16(exactly: code) {
          if let defined = NWProtocolWebSocket.CloseCode.Defined(rawValue: raw) {
            metadata.closeCode = .protocolCode(defined)
          } else if raw >= 3000 && raw <= 3999 {
            metadata.closeCode = .applicationCode(raw)
          } else if raw >= 4000 && raw <= 4999 {
            metadata.closeCode = .privateCode(raw)
          } else {
            metadata.closeCode = .protocolCode(.normalClosure)
          }
        } else {
          metadata.closeCode = .protocolCode(.normalClosure)
        }
        let context = NWConnection.ContentContext(identifier: "ws-close", metadata: [metadata])
        self.connection.send(content: Data(reason.utf8), contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] _ in
          self?.finishClose(code: code, reason: reason)
        })
      } else {
        self.finishClose(code: code, reason: reason)
      }
    }
  }

  private func receiveLoop() {
    connection.receiveMessage { [weak self] data, context, _, error in
      guard let self = self, !self.closed else { return }
      if let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata {
        switch meta.opcode {
        case .text:
          let text = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
          self.emit("wsMessage", ["id": self.id, "data": text])
        case .close:
          let closeCode: Int
          switch meta.closeCode {
          case .protocolCode(let defined):
            closeCode = Int(defined.rawValue)
          case .applicationCode(let appCode):
            closeCode = Int(appCode)
          case .privateCode(let privCode):
            closeCode = Int(privCode)
          @unknown default:
            closeCode = 1000
          }
          let reason = data.map { String(decoding: $0, as: UTF8.self) } ?? ""
          self.finishClose(code: closeCode, reason: reason)
          return
        default:
          break
        }
      }
      if let error = error {
        self.emit("wsError", ["id": self.id, "code": "NETWORK", "message": error.localizedDescription])
        self.finishClose(code: 1006, reason: error.localizedDescription)
        return
      }
      self.receiveLoop()
    }
  }

  private func finishClose(code: Int, reason: String) {
    guard !closed else { return }
    closed = true
    connection.cancel()
    emit("wsClose", ["id": id, "code": code, "reason": reason])
  }
}

public class MaestrlyPinnedTransportModule: Module {
  private let lock = NSLock()
  private var streams: [String: PinnedHttpTask] = [:]
  private var sockets: [String: PinnedWebSocketTask] = [:]

  public func definition() -> ModuleDefinition {
    Name("MaestrlyPinnedTransport")

    Events("streamOpen", "streamData", "streamEnd", "wsOpen", "wsMessage", "wsClose", "wsError")

    OnDestroy {
      self.lock.lock()
      let openStreams = Array(self.streams.values)
      let openSockets = Array(self.sockets.values)
      self.streams.removeAll()
      self.sockets.removeAll()
      self.lock.unlock()
      openStreams.forEach { $0.cancel() }
      openSockets.forEach { $0.close(code: 1001, reason: "destroyed") }
    }

    AsyncFunction("request") { (options: [String: Any], promise: Promise) in
      guard let urlString = options["url"] as? String, let url = URL(string: urlString) else {
        promise.reject("INVALID_URL", "Invalid URL")
        return
      }
      let method = (options["method"] as? String) ?? "GET"
      let headers = (options["headers"] as? [String: String]) ?? [:]
      let body = options["body"] as? String
      let pin = options["pin"] as? String
      let timeoutMs = (options["timeoutMs"] as? Int) ?? 15000

      do {
        var holder: PinnedHttpTask?
        let task = try PinnedHttpTask(
          url: url,
          method: method,
          headers: headers,
          body: body,
          pin: pin,
          timeoutMs: timeoutMs,
          isStream: false,
          onComplete: { result in
            _ = holder
            holder = nil
            switch result {
            case .success(let payload):
              promise.resolve(payload)
            case .failure(let error):
              let code = (error.userInfo["code"] as? String) ?? "NETWORK"
              promise.reject(code, error.localizedDescription)
            }
          }
        )
        holder = task
        task.start()
      } catch {
        promise.reject("INVALID_URL", error.localizedDescription)
      }
    }

    Function("openStream") { (id: String, options: [String: Any]) in
      guard let urlString = options["url"] as? String, let url = URL(string: urlString) else {
        self.sendEvent("streamEnd", ["id": id, "code": "INVALID_URL", "error": "Invalid URL"])
        return
      }
      let headers = (options["headers"] as? [String: String]) ?? [:]
      let pin = options["pin"] as? String
      let timeoutMs = (options["timeoutMs"] as? Int) ?? 15000

      do {
        let task = try PinnedHttpTask(
          url: url,
          method: "GET",
          headers: headers,
          body: nil,
          pin: pin,
          timeoutMs: timeoutMs,
          isStream: true,
          onHead: { [weak self] status, _, fingerprint in
            self?.sendEvent("streamOpen", ["id": id, "status": status, "fingerprint": fingerprint])
          },
          onChunk: { [weak self] chunk in
            self?.sendEvent("streamData", ["id": id, "chunk": chunk])
          },
          onComplete: { [weak self] result in
            self?.lock.lock()
            self?.streams.removeValue(forKey: id)
            self?.lock.unlock()
            switch result {
            case .success:
              self?.sendEvent("streamEnd", ["id": id])
            case .failure(let error):
              let code = (error.userInfo["code"] as? String) ?? "NETWORK"
              self?.sendEvent("streamEnd", ["id": id, "code": code, "error": error.localizedDescription])
            }
          }
        )
        self.lock.lock()
        let previous = self.streams.updateValue(task, forKey: id)
        self.lock.unlock()
        previous?.cancel()
        task.start()
      } catch {
        self.sendEvent("streamEnd", ["id": id, "code": "INVALID_URL", "error": error.localizedDescription])
      }
    }

    Function("closeStream") { (id: String) in
      self.lock.lock()
      let task = self.streams.removeValue(forKey: id)
      self.lock.unlock()
      task?.cancel()
    }

    Function("openSocket") { (id: String, options: [String: Any]) in
      guard let urlString = options["url"] as? String, let url = URL(string: urlString) else {
        self.sendEvent("wsError", ["id": id, "code": "INVALID_URL", "message": "Invalid WebSocket URL"])
        self.sendEvent("wsClose", ["id": id, "code": 1006, "reason": "invalid-url"])
        return
      }
      let headers = (options["headers"] as? [String: String]) ?? [:]
      let pin = options["pin"] as? String
      let task = PinnedWebSocketTask(id: id, url: url, headers: headers, pin: pin) { [weak self] event, payload in
        if event == "wsClose" {
          self?.lock.lock()
          self?.sockets.removeValue(forKey: id)
          self?.lock.unlock()
        }
        self?.sendEvent(event, payload)
      }
      self.lock.lock()
      let previous = self.sockets.updateValue(task, forKey: id)
      self.lock.unlock()
      previous?.close(code: 1000, reason: "replaced")
      task.start()
    }

    Function("sendSocket") { (id: String, data: String) in
      self.lock.lock()
      let task = self.sockets[id]
      self.lock.unlock()
      task?.send(text: data)
    }

    Function("closeSocket") { (id: String, code: Int?, reason: String?) in
      self.lock.lock()
      let task = self.sockets.removeValue(forKey: id)
      self.lock.unlock()
      task?.close(code: code ?? 1000, reason: reason ?? "")
    }
  }
}
