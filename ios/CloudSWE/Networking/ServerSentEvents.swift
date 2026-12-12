import Foundation

/// One server-sent event: its `event:` line, its `data:` lines joined with newlines, and its `id:` line.
nonisolated struct ServerSentEvent: Hashable, Sendable {
    var event: String?
    var data: String
    /// Nil when the frame had no `id:` line; empty when it had an empty one.
    var id: String?
}

/// Reads a `text/event-stream` as it arrives, following the WHATWG event-stream rules: lines end with `\n`, `\r\n`
/// or `\r`; a blank line ends a frame; `:` lines are comments; `retry:` and unknown fields are ignored; a frame
/// without `data:` is dropped. Bytes can be split anywhere, even inside a line ending or a UTF-8 character.
nonisolated struct ServerSentEventParser: Sendable {
    private var line: [UInt8] = []
    private var afterCR = false
    private var event: String?
    private var data: [String] = []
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
        if line.first == UInt8(ascii: ":") { return nil }
        let text = String(decoding: line, as: UTF8.self)
        let field: Substring
        var value: Substring
        if let colon = text.firstIndex(of: ":") {
            field = text[..<colon]
            value = text[text.index(after: colon)...]
            if value.first == " " { value = value.dropFirst() }
        } else {
            field = text[...]
            value = ""
        }
        switch field {
        case "event": event = String(value)
        case "data": data.append(String(value))
        case "id" where !value.contains("\0"): id = String(value)
        default: break
        }
        return nil
    }

    private mutating func dispatch() -> ServerSentEvent? {
        defer {
            event = nil
            data = []
            id = nil
        }
        guard !data.isEmpty else { return nil }
        return ServerSentEvent(event: event, data: data.joined(separator: "\n"), id: id)
    }
}
