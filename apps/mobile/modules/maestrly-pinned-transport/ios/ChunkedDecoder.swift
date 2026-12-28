import Foundation

/// Incrementally decodes HTTP/1.1 `Transfer-Encoding: chunked` payloads.
final class ChunkedDecoder {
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
        // Data.removeFirst can advance startIndex. Read the next size line from the remaining slice.
        let line = String(decoding: buffer[..<range.lowerBound], as: UTF8.self)
          .split(separator: ";", maxSplits: 1)
          .first?
          .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        buffer.removeSubrange(..<range.upperBound)
        guard let size = Int(line, radix: 16), size >= 0, size <= Int.max - 2 else {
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
