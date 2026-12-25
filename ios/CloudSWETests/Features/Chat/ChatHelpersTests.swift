import Foundation
import Network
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
        // Absolute sandbox paths.
        ("/home/user/bubbles/src/theme.ts:42", "bubbles/src/theme.ts", 42),
        ("/workspace/1f0c2d9e-5b7a-4c3d-9e8f-0a1b2c3d4e5f/bubbles/src/theme.ts", "bubbles/src/theme.ts", nil),
        ("/workspace/bubbles/src/theme.ts", "bubbles/src/theme.ts", nil),
        ("/home/user/notes/todo.md", "notes/todo.md", nil),
        ("/home/user/tools/lint/rules.ts", "tools/lint/rules.ts", nil),
    ] as [(String, String, Int?)])
    func opensFilesInTheRepository(link: String, path: String, line: Int?) throws {
        let url = try #require(URL(string: link))
        #expect(ChatLink(url, paths: paths) == .file(path: path, line: line))
    }

    @Test(arguments: ["/etc/passwd", "../secrets.txt", "javascript:alert(1)", "ftp://example.com/a"])
    func refusesAnAbsolutePathOutsideTheWorkspace(link: String) throws {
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
    @Test func pairsEachQuestionWithItsAnswerAndDeclinesAsEmptyPairs() {
        let pairs = QuestionAnswers.pairs(of: .question(TranscriptSamples.answeredQuestion))
        #expect(pairs?.map(\.answer) == ["node:test mock timers", "No, replace it"])
        #expect(QuestionAnswers.pairs(of: .question(Sample.question(state: .declined))) == [])
        #expect(QuestionAnswers.pairs(of: .person) == nil)
    }
}

struct ChatHeaderStatusTests {
    /// While the chat opens the header reads the list's row, and must say what the session then says.
    @Test func saysTheSameFromTheListRow() {
        func line(_ row: SessionSummary) -> String { ChatHeaderStatus(listed: row).line }
        #expect(line(Sample.summary()) == "Done · cloud-swe")
        #expect(line(Sample.summary(run: .running("run-1"), openRequests: 1, repo: nil)) == "Needs you")
        #expect(line(Sample.summary(archivedAt: Sample.now)) == "Archived · cloud-swe")
    }

    @Test func namesEveryRunState() {
        func word(_ run: RunState, workspace: Workspace.State = .running, asks: Bool = false, tool: Bool = false) -> String {
            let session = Sample.session(workspace: workspace, run: run, questions: asks ? [Sample.question()] : [])
            return ChatHeaderStatus(session: session, holdsUncertainTool: tool).word
        }
        let uncertain = RunState.uncertain(.init(runId: "run-1", operationId: "op-1", reason: "restarted"))
        let retrying = RunState.retrying(
            .init(runId: "run-1", code: Open(.overloaded), message: "", nextAttemptAt: Sample.now))
        #expect(word(Sample.failure(), asks: true, tool: true) == "Failed")
        #expect(word(uncertain) == "Checking")
        #expect(word(.running("run-1"), tool: true) == "Checking")
        #expect(word(retrying) == "Retrying")
        #expect(word(.running("run-1"), workspace: .starting) == "Starting")
        #expect(word(.running("run-1"), workspace: .waiting) == "Waiting")
        #expect(word(.running("run-1")) == "Running")
        #expect(word(.cancelling("run-1")) == "Stopping")
        #expect(word(.waiting(.init(runId: "run-1", for: Open(.subagents)))) == "Waiting")
        #expect(word(.cancelled("run-1")) == "Stopped")
        #expect(word(.completed("run-1")) == "Done")
    }
}

struct SandboxWaitTextTests {
    @Test func saysWhatIsMissingSinceWhenAndWhenTheServerAsksAgain() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "UTC"))
        let since = Date(timeIntervalSince1970: 1_784_037_900)  // 2026-07-14 14:05
        func wait(_ shortage: Workspace.Wait.Shortage, next minutes: Double? = nil) -> Workspace.Wait {
            .init(for: Open(shortage), since: since, nextTryAt: minutes.map { since.addingTimeInterval($0 * 60) })
        }
        func sentence(_ wait: Workspace.Wait) -> String {
            SandboxWaitText.sentence(wait, calendar: calendar, locale: Locale(identifier: "en_GB"))
        }
        #expect(sentence(wait(.memory)) == "The sandbox server has no memory left. Waiting since 14:05.")
        #expect(sentence(wait(.machine)) == "Boat can’t start sandboxes right now. Waiting since 14:05.")
        #expect(
            sentence(wait(.starts, next: 15))
                == "Boat’s start limit is reached. Waiting since 14:05, next try 14:20.")
        #expect(sentence(wait(.starts, next: 720)).hasSuffix("next try Wed 02:05."))
        #expect(sentence(wait(.limit)) == "Boat allows no more sandboxes at once. Waiting since 14:05.")
        #expect(sentence(wait(.answer)) == "The sandbox service doesn’t answer. Waiting since 14:05.")
        #expect(
            sentence(wait(.sandbox, next: 5))
                == "This chat’s sandbox didn’t start. Waiting since 14:05, next try 14:10.")
        let all = [wait(.memory), wait(.machine), wait(.starts), wait(.limit), wait(.answer), wait(.sandbox)]
        #expect(
            all.map(SandboxWaitText.word) == [
                "Waiting for room", "Waiting for a machine", "Start limit reached", "Sandbox limit reached",
                "Waiting for an answer", "Sandbox didn’t start",
            ])
    }
}

struct NetworkRouteTests {
    @Test func reconnectsOnlyWhenTheNetworkCameBackOrMoved() {
        let wifi = NetworkRoute(isUp: true, interfaces: [.wifi])
        let cellular = NetworkRoute(isUp: true, interfaces: [.cellular])
        let down = NetworkRoute(isUp: false, interfaces: [])
        #expect(cellular.callsForReconnect(after: wifi))
        #expect(wifi.callsForReconnect(after: NetworkRoute(isUp: false, interfaces: [.wifi])))
        #expect(!wifi.callsForReconnect(after: wifi))
        #expect(!down.callsForReconnect(after: wifi))
    }
}

struct TranscriptFormatTests {
    @Test func timesAndCountdowns() {
        #expect([48, 108, 125, 3_840].map(TranscriptFormat.duration) == ["48s", "1m 48s", "2m 05s", "1h 04m"])
        #expect([24, 65].map(TranscriptFormat.countdown) == ["0:24", "1:05"])
    }
}

struct ToolSummaryTests {
    @Test(arguments: [
        ("read", ["path": "src/a.ts"], "Read src/a.ts"),
        ("edit", ["path": "src/a.ts"], "Edited src/a.ts"),
        ("write", ["path": "src/a.ts"], "Wrote src/a.ts"),
        ("bash", ["command": "pnpm test\npnpm lint"], "Ran pnpm test"),
        ("bash_background", ["command": "pnpm dev\n# watch"], "Started pnpm dev"),
        ("bash_output", [:], "Checked a background command"),
        ("bash_stop", [:], "Stopped a background command"),
        ("grep", ["pattern": "retry"], "Searched for retry"),
        ("find", ["pattern": "*.ts"], "Looked for *.ts"),
        ("ls", ["path": "src"], "Listed src"),
        ("web_search", ["query": "github rate limits"], "Searched the web for github rate limits"),
        ("execute", [:], "Ran a script"),
        ("skill", ["name": "review"], "Used the skill review"),
        ("mcp_search", ["query": "open issues"], "Searched the MCP tools for open issues"),
        ("mcp_call", ["server": "linear", "tool": "list_issues"], "Used linear list_issues"),
        ("mcp_call", [:], "Used an MCP tool"),
        ("delegate_task", ["title": "Time the tests"], "Started subagent Time the tests"),
        ("task_status", [:], "Checked on the subagents"),
        ("thread_send", [:], "Wrote to a chat"),
        ("git", [:], "Used Git"),
        ("environment", [:], "Updated the environment"),
        ("set_environment_variable", [:], "Updated the environment"),
        ("request_network_secret", [:], "Updated the environment"),
        ("deploy", [:], "Used deploy"),
    ] as [(String, [String: String], String)])
    func aCallIsAVerbAndItsTarget(tool: String, arguments: [String: String], line: String) throws {
        let call = Sample.toolActivity(tool, arguments: arguments.mapValues(JSONValue.string))
        let summary = try #require(ToolSummary(call))
        #expect([summary.verb, summary.target].compactMap(\.self).joined(separator: " ") == line)
    }
}

struct ToolGroupSummaryTests {
    @Test func namesTheTwoKindsThatMatterMostInTheOrderTheyHappened() {
        let calls = ["read", "grep", "edit", "web_search", "bash", "bash"].map {
            Sample.toolActivity($0, arguments: ["path": .string("src/\($0).ts")])
        }
        #expect(ToolGroupSummary.sentence(calls.compactMap { ToolSummary($0) }) == "Changed 1 file, ran 2 commands, and performed 3 other actions")
    }
}
