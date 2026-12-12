import Testing

@testable import CloudSWE

@Suite struct CodeTextMarksTests {
    @Test func theInfoMarkIsMarkedAsText() {
        #expect(DSCodeBlock.textMarks("\u{2139} tests 6") == "\u{2139}\u{FE0E} tests 6")
    }

    @Test func anEmojiMarkerAfterTheInfoMarkIsReplaced() {
        #expect(DSCodeBlock.textMarks("\u{2139}\u{FE0F} pass 6") == "\u{2139}\u{FE0E} pass 6")
        #expect(DSCodeBlock.textMarks("\u{2139}\u{FE0E} fail 0") == "\u{2139}\u{FE0E} fail 0")
    }

    @Test func otherTextIsUnchanged() {
        #expect(DSCodeBlock.textMarks("✔ forwards a push 38ms\n") == "✔ forwards a push 38ms\n")
    }
}
