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

    @Test func wrapLineBreaksOnlyAtSpacesWithCappedHangingIndent() {
        #expect(DSCodeWrapper.wrapLine("", maxColumns: 20) == [.init(isContinuation: false, text: "", columnCount: 0)])
        #expect(DSCodeWrapper.wrapLine("   ", maxColumns: 20) == [.init(isContinuation: false, text: "   ", columnCount: 3)])

        // Preserves internal spacing, wraps at spaces, and indents continuations by leading + extraHangingIndent.
        let wrapped = DSCodeWrapper.wrapLine("  foo   bar baz qux", maxColumns: 14, extraHangingIndent: 2)
        #expect(wrapped == [
            .init(isContinuation: false, text: "  foo   bar", columnCount: 11),
            .init(isContinuation: true, text: "    baz qux", columnCount: 11),
        ])

        // Hanging indent is capped at max(2, limit / 3), and unbroken tokens wider than maxColumns stay intact.
        let deep = DSCodeWrapper.wrapLine("        short superlongunbrokentoken", maxColumns: 15, extraHangingIndent: 2)
        #expect(deep == [
            .init(isContinuation: false, text: "        short", columnCount: 13),
            .init(isContinuation: true, text: "     superlongunbrokentoken", columnCount: 27),
        ])

        // Effective limit never drops below 12 columns.
        let tiny = DSCodeWrapper.wrapLine("aa bb cc dd ee", maxColumns: 4)
        #expect(tiny.first?.text == "aa bb cc dd")
        #expect(tiny.last?.isContinuation == true)
    }
}
