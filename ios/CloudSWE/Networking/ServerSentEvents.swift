import Foundation

/// One server-sent event: its `event:` line, its `data:` lines joined with newlines, and its `id:` line.
nonisolated struct ServerSentEvent: Hashable, Sendable {
    var event: String?
    /// The `data:` lines joined with newlines, as the UTF-8 bytes they came in, ready for a JSON decoder.
    var payload: Data
    /// Nil when the frame had no `id:` line; empty when it had an empty one.
    var id: String?

    init(event: String? = nil, payload: Data, id: String? = nil) {
        self.event = event
        self.payload = payload
        self.id = id
    }

    init(event: String? = nil, data: String, id: String? = nil) {
        self.init(event: event, payload: Data(data.utf8), id: id)
    }

    var data: String { String(decoding: payload, as: UTF8.self) }
}

/// Reads a `text/event-stream` as it arrives, following the WHATWG event-stream rules: lines end with `\n`, `\r\n`
/// or `\r`; a blank line ends a frame; `:` lines are comments; `retry:` and unknown fields are ignored; a frame
/// without `data:` is dropped. Bytes can be split anywhere, even inside a line ending or a UTF-8 character.
///
/// A `data:` line's bytes go into the frame's payload as they are, never through a `String`: a `live` event carries
/// the whole answer so far, and a snapshot can be a megabyte.
nonisolated struct ServerSentEventParser: Sendable {
    private var line: [UInt8] = []
    private var afterCR = false
    private var event: String?
    private var data = Data()
    private var hasData = false
    private var id: String?

    init() {}

    /// Takes the next bytes and returns the frames they finish, in order.
    mutating func feed(_ bytes: some Sequence<UInt8>) -> [ServerSentEvent] {
        var frames: [ServerSentEvent] = []
        for byte in bytes {
            if let frame = feed(byte) { frames.append(frame) }
        }
        return frames
    }

    /// Takes one byte and returns the frame it finishes, if any.
    mutating func feed(_ byte: UInt8) -> ServerSentEvent? {
        let wasAfterCR = afterCR
        afterCR = false
        switch byte {
        case UInt8(ascii: "\n") where wasAfterCR:
            // The second half of a `\r\n` the `\r` already ended.
            return nil
        case UInt8(ascii: "\r"):
            afterCR = true
            return endLine()
        case UInt8(ascii: "\n"):
            return endLine()
        default:
            line.append(byte)
            return nil
        }
    }

    private mutating func endLine() -> ServerSentEvent? {
        defer { line.removeAll(keepingCapacity: true) }
        guard !line.isEmpty else { return dispatch() }
        let colon = UInt8(ascii: ":")
        if line.first == colon { return nil }
        let fieldEnd = line.firstIndex(of: colon) ?? line.endIndex
        var valueStart = fieldEnd == line.endIndex ? fieldEnd : fieldEnd + 1
        if valueStart < line.endIndex, line[valueStart] == UInt8(ascii: " ") { valueStart += 1 }
        let field = line[..<fieldEnd]
        let value = line[valueStart...]
        if field.elementsEqual("data".utf8) {
            if hasData { data.append(UInt8(ascii: "\n")) }
            data.append(contentsOf: value)
            hasData = true
        } else if field.elementsEqual("event".utf8) {
            event = String(decoding: value, as: UTF8.self)
        } else if field.elementsEqual("id".utf8), !value.contains(0) {
            id = String(decoding: value, as: UTF8.self)
        }
        return nil
    }

    private mutating func dispatch() -> ServerSentEvent? {
        defer {
            event = nil
            data = Data()
            hasData = false
            id = nil
        }
        guard hasData else { return nil }
        return ServerSentEvent(event: event, payload: data, id: id)
    }
}
