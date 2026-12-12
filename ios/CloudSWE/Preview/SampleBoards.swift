#if DEBUG
import Foundation

/// The accounts the design board draws. Chats keep their IDs across them, since an ID comes from a title.
nonisolated extension SampleState {
    /// 04 Chats and 04d Chats archived, with three environments, a saved key and a sandbox to browse. The running chat
    /// (09, 16b) and the finished one (13, 16) have transcripts.
    static var chats: SampleState {
        var state = SampleState()
        state.add(retryChat, preview: "Backoff is in. Running the proxy tests against it now.", entries: retryEntries)
        state.live[retryConversation] = Sample.live()
        state.add(
            flakyChat(questions: [
                Sample.question(),
                Sample.question(
                    id: QuestionID(Sample.uuid(101)),
                    items: [
                        Sample.questionItem(
                            "Fix the same wait in sandbox-cap.test.ts?", header: "Scope",
                            options: [("Yes, fix both", "One change."), ("Only this test", "Keep the diff small.")])
                    ]),
            ]),
            preview: "Done: the renewal now waits for one retry before it gives up and logs why.")
        state.add(darkModeChat, preview: "Dark mode is in. I opened a pull request.", entries: darkModeEntries)
        state.add(bumpChat, preview: "All 214 tests pass on the new version.")
        state.add(
            Sample.session(
                title: "Try E2B desktop sandboxes", run: .completed("run-desktop"), repos: [],
                updatedAt: Sample.ago(days: 2)),
            preview: "The desktop template boots in 9 seconds.")
        state.add(auditChat(Sample.failure(run: "run-audit")), preview: "I traced the 503 to the readiness check.")
        for (title, days, repo) in [
            ("Move sign-in to PKCE", 3.0, "cloud-swe"), ("Trim the Docker test image", 11, "cloud-swe"),
            ("Rename the scoreboard tabs", 24, "bubbles"), ("Spike E2B snapshot restore", 29, "cloud-swe"),
        ] {
            state.add(
                Sample.session(
                    title: title, workspace: .stopped, run: .completed("run-archived"),
                    repos: [Sample.repo(url: "https://github.com/sudoanmol/\(repo)")],
                    archivedAt: Sample.ago(days: days), updatedAt: Sample.ago(days: days)))
        }
        state.environments = [
            Sample.environment("dev", variables: ["NODE_ENV": Sample.variable("development")], secrets: [:]),
            Sample.environment("production", variables: ["NODE_ENV": Sample.variable("production")]),
            Sample.environment(),
        ]
        state.addSandbox()
        return state
    }

    /// 03 Inbox: a secret request, a chat with two questions in one request, and two updates.
    static var inbox: SampleState {
        var state = SampleState()
        state.add(
            Sample.session(
                title: "Wire up Stripe checkout", run: .running("run-stripe"),
                repos: [Sample.repo(url: "https://github.com/sudoanmol/store")],
                secretRequests: [Sample.secretRequest()], updatedAt: Sample.ago(minutes: 2)))
        state.add(flakyChat(questions: [Sample.question()]))
        state.add(bumpChat, preview: "All 214 tests pass on the new version.")
        state.add(auditChat(Sample.failure(.refused, message: "the model refused", run: "run-audit")))
        state.environments = [Sample.environment()]
        return state
    }

    /// 05 Search for `retry`: `chats` plus the two matches the main board doesn't show. (05b searches `chats`.)
    static var search: SampleState {
        var state = chats
        state.add(
            Sample.session(
                title: "Back off and retry follow-up delivery", run: .completed("run-delivery"),
                updatedAt: Sample.ago(days: 18)))
        state.add(
            Sample.session(
                title: "Spike a queue for webhooks", run: .completed("run-queue"),
                repos: [Sample.repo(url: "https://github.com/sudoanmol/retry-lab")], archivedAt: Sample.ago(days: 20),
                updatedAt: Sample.ago(days: 21)))
        return state
    }

    // MARK: Chats

    static var retryChat: Session {
        Sample.session(
            title: "Retry Git proxy pushes on 429", run: .running("run-retry"), todos: Sample.todos,
            backgroundCommands: Sample.backgroundCommands, updatedAt: Sample.ago(minutes: 1))
    }

    static var retryConversation: ConversationRef {
        ConversationRef(session: retryChat.id, conversation: retryChat.activeConversationId)
    }

    static var darkModeChat: Session {
        Sample.session(
            title: "Dark mode for the scoreboard", workspace: .stopped, run: .completed("run-dark"),
            repos: [Sample.repo(url: "https://github.com/sudoanmol/bubbles")],
            backgroundCommands: [Sample.backgroundCommand("pnpm build", state: Sample.exited())],
            updatedAt: Sample.ago(hours: 2))
    }

    static var darkModeConversation: ConversationRef {
        ConversationRef(session: darkModeChat.id, conversation: darkModeChat.activeConversationId)
    }

    private static func flakyChat(questions: [Question]) -> Session {
        Sample.session(
            title: "Fix the flaky keep-alive test", run: .running("run-flaky"), questions: questions,
            updatedAt: Sample.ago(minutes: 4))
    }

    private static var bumpChat: Session {
        Sample.session(
            title: "Bump Pi and rerun codemode tests", run: .completed("run-bump"), updatedAt: Sample.ago(hours: 5))
    }

    private static func auditChat(_ run: RunState) -> Session {
        Sample.session(title: "Audit the sandbox_not_ready path", run: run, updatedAt: Sample.ago(days: 4))
    }

    private static var retryEntries: [Entry] {
        [
            Sample.user(),
            Sample.assistant(reasoning: "The push path forwards once and gives up on any error."),
            // The sample sandbox holds this file, so "Open in Files" from these steps finds it.
            Sample.tool(
                "read", arguments: ["path": .string("cloud-swe/server/src/git/proxy.ts")],
                outcome: .succeeded(output: nil), id: "3"),
            Sample.tool(
                "edit", arguments: ["path": .string("cloud-swe/server/src/git/proxy.ts")],
                outcome: .succeeded(output: nil), id: "4",
                details: .object(["patch": .string(Sample.proxyPatch)])),
        ]
    }

    private static var darkModeEntries: [Entry] {
        [
            Sample.user(
                "Add a dark mode to the scoreboard that follows the system setting, with a manual override.",
                at: Sample.ago(hours: 2.2)),
            Sample.tool(
                arguments: ["command": .string("pnpm test")], outcome: .succeeded(output: "41 tests passed"), id: "2",
                at: Sample.ago(hours: 2.1)),
            Sample.assistant(
                "Dark mode is in. The scoreboard follows the system setting and remembers a manual override. The switch lives in [src/theme.ts:42](src/theme.ts:42) and the tests are in [theme.test.ts](theme.test.ts). I opened [sudoanmol/bubbles#8](https://github.com/sudoanmol/bubbles/pull/8).",
                id: "3", at: Sample.ago(hours: 2)),
        ]
    }

    /// The workspace of 19, 19b, 18 and 18b.
    private mutating func addSandbox() {
        let source = "cloud-swe/server/src"
        for listing in [
            Sample.directory("", entries: [Sample.folder("cloud-swe")]),
            Sample.directory(),
            Sample.directory("cloud-swe/server", entries: [Sample.folder(source), Sample.folder("cloud-swe/server/test")]),
            Sample.directory(
                source,
                entries: [
                    Sample.folder("\(source)/git"), Sample.folder("\(source)/sandbox"), Sample.file("\(source)/env.ts"),
                ]),
            Sample.directory(
                "\(source)/git", entries: [Sample.file("\(source)/git/proxy.ts"), Sample.file("\(source)/git/remote.ts")]),
        ] {
            directories[listing.path] = listing
        }
        let proxy = Sample.fileContent()
        files[proxy.path] = proxy
        changes = Sample.changes()
        refs = Sample.gitRefs()
        let server = Sample.backgroundCommands[0]
        outputs[server.id] = Sample.backgroundOutput("VITE ready in 412 ms\nLocal: http://localhost:5173/\n", command: server)
    }
}
#endif
