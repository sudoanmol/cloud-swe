import Foundation
import Testing

@testable import CloudSWE

struct LineBreaksTests {
    @Test func keepsEachLineTheAgentWrote() throws {
        let kept = LineBreaks.kept("1\n2\n3")
        #expect(kept == "1  \n2  \n3")
        let shown = String(try AttributedString(markdown: kept).characters)
        #expect(!shown.contains("1 2"))
    }

    @Test func leavesParagraphsListsAndCodeAlone() {
        #expect(LineBreaks.kept("Done.\n\nAll tests pass.") == "Done.\n\nAll tests pass.")
        #expect(LineBreaks.kept("```swift\nlet a = 1\nlet b = 2\n```\nAfter\nthat") == "```swift\nlet a = 1\nlet b = 2\n```\nAfter  \nthat")
        #expect(LineBreaks.kept("~~~\nx\ny\n~~~") == "~~~\nx\ny\n~~~")
        #expect(LineBreaks.kept("```\n~~~\nx\ny\n```") == "```\n~~~\nx\ny\n```")
    }

    @Test func readsWindowsLineEndingsAndLongFences() {
        #expect(LineBreaks.kept("1\r\n2\r\n\r\n3") == "1  \n2\n\n3")
        let nested = "````\n```swift\nlet a = 1\n```\n````\nAfter\nthat"
        #expect(LineBreaks.kept(nested) == "````\n```swift\nlet a = 1\n```\n````\nAfter  \nthat")
    }

    @Test func aBreakBeforeAListOrAfterAHeadingChangesNothingShown() throws {
        for text in ["Changed:\n- proxy.ts\n- retry.ts", "## Done\nAll six tests pass.", "| A | B |\n| --- | --- |\n| 1 | 2 |"] {
            let plain = try AttributedString(markdown: text)
            let kept = try AttributedString(markdown: LineBreaks.kept(text))
            #expect(String(kept.characters) == String(plain.characters), "\(text)")
        }
    }
}
