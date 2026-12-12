import Foundation
import Testing

@testable import CloudSWE

struct ServerSentEventParserTests {
    private func parse(_ chunks: [String]) -> [ServerSentEvent] {
        var parser = ServerSentEventParser()
        return chunks.flatMap { parser.feed(Array($0.utf8)) }
    }

    private func parse(_ text: String) -> [ServerSentEvent] { parse([text]) }

    @Test func readsEventIdAndData() {
        #expect(parse("event: session\nid: 7\ndata: {\"a\":1}\n\n") == [
            ServerSentEvent(event: "session", data: #"{"a":1}"#, id: "7"),
        ])
    }

    @Test func anEmptyIdLineIsAnEmptyIdAndAMissingOneIsNil() {
        #expect(parse("event: snapshot\nid:\ndata: x\n\nevent: live\ndata: y\n\n") == [
            ServerSentEvent(event: "snapshot", data: "x", id: ""),
            ServerSentEvent(event: "live", data: "y", id: nil),
        ])
    }

    @Test func joinsMultiLineDataWithNewlines() {
        #expect(parse("data: {\ndata:   \"a\": 1\ndata: }\n\n") == [ServerSentEvent(data: "{\n  \"a\": 1\n}")])
    }

    @Test func dropsOnlyOneSpaceAfterTheColon() {
        #expect(parse("data:x\n\ndata:  y\n\n").map(\.data) == ["x", " y"])
    }

    @Test func ignoresCommentsRetryAndUnknownFields() {
        #expect(parse(": keep-alive\nretry: 3000\nfoo: bar\ndata: x\n:another\n\n") == [ServerSentEvent(data: "x")])
    }

    @Test func aFrameWithoutDataIsDropped() {
        #expect(parse("event: session\nid: 4\n\n: only a comment\n\n").isEmpty)
    }

    @Test func anUnfinishedFrameIsNotSent() {
        #expect(parse("data: x\n").isEmpty)
        #expect(parse("data: x").isEmpty)
    }

    @Test func eachFrameStartsFresh() {
        #expect(parse("event: a\nid: 1\ndata: x\n\ndata: y\n\n") == [
            ServerSentEvent(event: "a", data: "x", id: "1"),
            ServerSentEvent(data: "y"),
        ])
    }

    @Test(arguments: ["\r\n", "\r", "\n"])
    func readsEveryLineEnding(_ end: String) {
        let text = ["event: live", "id: 9", "data: a", "data: b", "", "data: c", "", ""].joined(separator: end)
        #expect(parse(text) == [
            ServerSentEvent(event: "live", data: "a\nb", id: "9"),
            ServerSentEvent(data: "c"),
        ])
    }

    @Test func chunksSplitAnywhereGiveTheSameFrames() {
        let text = "event: live\r\nid: 12\r\ndata: {\"text\":\"héllo ✓\"}\r\n\r\n: ping\r\n\r\ndata: two\n\n"
        let whole = parse(text)
        #expect(whole.count == 2)
        #expect(whole.first?.data == #"{"text":"héllo ✓"}"#)
        let bytes = Array(text.utf8)
        for split in 1..<bytes.count {
            var parser = ServerSentEventParser()
            let frames = parser.feed(bytes[..<split]) + parser.feed(bytes[split...])
            #expect(frames == whole, "split at byte \(split)")
        }
        var parser = ServerSentEventParser()
        #expect(bytes.flatMap { parser.feed([$0]) } == whole)
    }
}
