import Testing

@testable import CloudSWE

struct PreviewTextTests {
    @Test(arguments: [
        ("The top level holds one entry, `cloud-swe-e2e`.", "The top level holds one entry, cloud-swe-e2e."),
        ("It is **done** and *tested*.", "It is done and tested."),
        ("See [the docs](https://example.com/x) now.", "See the docs now."),
        ("# Summary\nAll green.", "Summary All green."),
        ("- first\n- second", "first second"),
        ("1. one\n2. two", "one two"),
        ("> quoted", "quoted"),
        ("~~old~~ new", "old new"),
        ("  spaced \n\n out  ", "spaced out"),
        ("snake_case_name and a * b", "snake_case_name and a * b"),
        ("plain words", "plain words"),
        ("", ""),
    ])
    func stripsInlineMarkdown(markdown: String, plain: String) {
        #expect(PreviewText.plain(markdown) == plain)
    }

    @Test func aCutStretchKeepsItsEllipsesAndLosesItsStrayMarks() {
        #expect(PreviewText.plain("…the file `cloud-swe-e2e") == "…the file cloud-swe-e2e")
        #expect(PreviewText.plain("**Done and…") == "Done and…")
    }

    @Test func aRowAndASearchResultShowThePlainText() {
        let chat = Sample.summary(preview: "The top level holds one entry, `cloud-swe-e2e`.")
        #expect(ChatText.preview(chat) == "The top level holds one entry, cloud-swe-e2e.")
        let content = ChatRowContent(chat, isUnread: false, now: Sample.now)
        #expect(content.preview == "The top level holds one entry, cloud-swe-e2e.")
        #expect(!content.accessibilityLabel.contains("`"))
        let result = SearchSessionsResponse.Result(
            session: chat, match: .preview(snippet: "…holds one entry, `cloud-swe-e2e`."))
        let found = SearchRowContent(result, words: ["entry"], now: Sample.now)
        #expect(found.detail == "…holds one entry, cloud-swe-e2e.")
        #expect(!found.accessibilityLabel.contains("`"))
    }
}
