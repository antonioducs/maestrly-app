import Foundation

@main
struct ChunkedDecoderTests {
  static func main() throws {
    // Node can deliver the entire response, including the terminating size line, in one receive.
    let body = #"{"name":"Computer","addresses":["192.0.2.1"]}"#
    let wire = Data("\(String(body.utf8.count, radix: 16))\r\n\(body)\r\n0\r\n\r\n".utf8)
    for split in 0...wire.count {
      let decoder = ChunkedDecoder()
      var decoded = try decoder.push(wire.prefix(split))
      decoded.append(try decoder.push(wire.dropFirst(split)))
      precondition(decoded == Data(body.utf8) && decoder.done, "Failed at split \(split)")
    }

    // An open event stream must deliver each frame without waiting for the final chunk.
    let stream = ChunkedDecoder()
    let first = try stream.push(Data("d\r\ndata: hello\n\n\r\n8\r".utf8))
    precondition(first == Data("data: hello\n\n".utf8) && !stream.done)
    let next = try stream.push(Data("\n: ping\n\n\r\n8\r\n: ping\n\n\r\n".utf8))
    precondition(next == Data(": ping\n\n: ping\n\n".utf8) && !stream.done)

    // Adding the two trailing CRLF bytes must not overflow on a malformed size line.
    let oversized = Data("\(String(Int.max, radix: 16))\r\n".utf8)
    let invalid = try? ChunkedDecoder().push(oversized)
    precondition(invalid == nil)
  }
}
