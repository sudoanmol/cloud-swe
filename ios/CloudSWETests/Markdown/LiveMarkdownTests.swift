import Testing

@testable import CloudSWE

struct LiveMarkdownTests {
    @Test func leavesFinishedTextAlone() {
        let text = "## Done\n\nAll **six** tests pass. See `proxy.ts`.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |"
        #expect(LiveMarkdown.settled(text) == text)
    }

    @Test func hidesATableUntilItsDividerRowIsFinished() {
        #expect(LiveMarkdown.settled("Intro\n\n| Status | Ret") == "Intro\n")
        #expect(LiveMarkdown.settled("Intro\n\n| Status | Retried |\n| --- | -") == "Intro\n")
        #expect(LiveMarkdown.settled("Intro\n\n| Status | Retried |\n| --- | --- |") == "Intro\n")
    }

    @Test func showsATableOnceARowFollowsItsDivider() {
        let text = "| Status | Retried |\n| --- | --- |\n| 429 | Y"
        #expect(LiveMarkdown.settled(text) == text)
    }

    @Test func closesAnOpenBoldOrCodeRun() {
        #expect(LiveMarkdown.settled("The proxy **retries a pu") == "The proxy **retries a pu**")
        #expect(LiveMarkdown.settled("Wrapped it in `retr") == "Wrapped it in `retr`")
    }

    @Test func showsALinksTextUntilItsAddressIsFinished() {
        #expect(LiveMarkdown.settled("See [proxy.ts](server/src/git/pro") == "See proxy.ts")
        #expect(LiveMarkdown.settled("See [proxy.ts](server/src/git/proxy.ts)") == "See [proxy.ts](server/src/git/proxy.ts)")
    }

    @Test func touchesNothingInsideAnOpenCodeBlock() {
        let text = "```ts\nconst a = `x\n| not a table"
        #expect(LiveMarkdown.settled(text) == text)
    }

    @Test func onlyTheLastLineIsClosed() {
        let text = "A stray ** star\n\nNext line is fine"
        #expect(LiveMarkdown.settled(text) == text)
    }
}
