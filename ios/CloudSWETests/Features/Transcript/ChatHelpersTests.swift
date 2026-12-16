import Foundation
import Testing

@testable import CloudSWE

struct ChatLinkTests {
    private let paths = WorkspacePaths(repos: [
        Repo(url: "https://github.com/sudoanmol/bubbles", path: "bubbles", base: true),
        Repo(url: "https://github.com/sudoanmol/lint", path: "tools/lint", base: false),
    ])

    @Test func opensWebAddressesOutsideTheApp() throws {
        let url = try #require(URL(string: "https://github.com/sudoanmol/bubbles/pull/8"))
        #expect(ChatLink(url, paths: paths) == .web(url))
    }

    @Test(arguments: [
        ("src/theme.ts:42", "bubbles/src/theme.ts", 42),
        ("src/theme.ts:42:7", "bubbles/src/theme.ts", 42),
        ("src/theme.ts#L12", "bubbles/src/theme.ts", 12),
        ("./theme.test.ts", "bubbles/theme.test.ts", nil),
        ("bubbles/src/app.tsx", "bubbles/src/app.tsx", nil),
    ] as [(String, String, Int?)])
    func opensFilesInTheRepository(link: String, path: String, line: Int?) throws {
        let url = try #require(URL(string: link))
        #expect(ChatLink(url, paths: paths) == .file(path: path, line: line))
    }

    @Test(arguments: [
        ("/home/user/bubbles/src/theme.ts:42", "bubbles/src/theme.ts", 42),
        ("/workspace/1f0c2d9e-5b7a-4c3d-9e8f-0a1b2c3d4e5f/bubbles/src/theme.ts", "bubbles/src/theme.ts", nil),
        ("/workspace/bubbles/src/theme.ts", "bubbles/src/theme.ts", nil),
        ("/home/user/notes/todo.md", "notes/todo.md", nil),
        ("/home/user/tools/lint/rules.ts", "tools/lint/rules.ts", nil),
    ] as [(String, String, Int?)])
    func opensAbsoluteSandboxPathsInTheWorkspace(link: String, path: String, line: Int?) throws {
        let url = try #require(URL(string: link))
        #expect(ChatLink(url, paths: paths) == .file(path: path, line: line))
    }

    @Test func refusesAnAbsolutePathOutsideTheWorkspace() throws {
        let url = try #require(URL(string: "/etc/passwd"))
        #expect(ChatLink(url, paths: paths) == nil)
    }

    @Test(arguments: ["../secrets.txt", "javascript:alert(1)", "ftp://example.com/a"])
    func refusesLinksThatLeaveTheWorkspace(link: String) throws {
        let url = try #require(URL(string: link))
        #expect(ChatLink(url, paths: paths) == nil)
    }
}

struct TodoProgressTests {
    @Test func tracksInProgressTaskAndProgressFraction() throws {
        let progress = try #require(TodoProgress(Sample.todos))
        #expect(progress.text == "2 of 3")
        #expect(abs(progress.fraction - 1.0 / 3) < 0.001)
    }

    @Test func hidesTheStripWhenEverythingIsDone() {
        #expect(TodoProgress([Sample.todo(1, status: .completed)]) == nil)
        #expect(TodoProgress([]) == nil)
    }
}

struct QuestionAnswersTests {
    @Test func readsBackTheMessageTheServerWritesAndDeclinesAsEmptyPairs() throws {
        let question = TranscriptSamples.answeredQuestion
        guard case .answered(let answered) = question.state else {
            Issue.record("not answered")
            return
        }
        let text = QuestionAnswers.message(for: question.questions, answered)
        #expect(QuestionAnswers.isAnswer(text))
        let pairs = try #require(QuestionAnswers.pairs(for: text, in: [question]))
        #expect(pairs.map(\.answer) == ["node:test mock timers", "No, replace it"])
        #expect(QuestionAnswers.pairs(for: QuestionAnswers.declinedText, in: []) == [])
    }

    @Test func leavesOrdinaryMessagesAlone() {
        #expect(!QuestionAnswers.isAnswer("Add a test for the manual override."))
    }
}

struct ChatHeaderStatusTests {
    /// While the chat opens the header reads the list's row, and must say what the session then says.
    @Test func saysTheSameFromTheListRow() {
        func line(_ row: SessionSummary) -> String {
            ChatHeaderStatus.line(.init(listed: row), repository: row.baseRepo?.name)
        }
        #expect(line(Sample.summary()) == "Done · cloud-swe")
        #expect(line(Sample.summary(run: .running("run-1"), openRequests: 1, repo: nil)) == "Needs you")
        #expect(line(Sample.summary(archivedAt: Sample.now)) == "Archived · cloud-swe")
    }
}
