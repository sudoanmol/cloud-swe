#if DEBUG
import Foundation

/// Short builders for valid protocol values, with sample text as defaults. IDs and dates are fixed, so a
/// screenshot never changes between runs: give a store `now: { Sample.now }` and date things with `Sample.ago`.
nonisolated enum Sample {
    /// 9:41 on Wednesday 18 November 2026, local time, so `Today`, `Mon` and `Sat` come out the same every run.
    static let now = Calendar(identifier: .gregorian)
        .date(from: DateComponents(timeZone: .current, year: 2026, month: 11, day: 18, hour: 9, minute: 41))!

    static func ago(minutes: Double = 0, hours: Double = 0, days: Double = 0) -> Date {
        now.addingTimeInterval(-(minutes * 60 + hours * 3600 + days * 86_400))
    }

    /// A fixed UUID by number.
    static func uuid(_ number: Int) -> String {
        "00000000-0000-4000-8000-\(hex(UInt64(number), digits: 12))"
    }

    /// A fixed UUID by name: the same text gives the same ID in every run.
    static func uuid(for name: String) -> String {
        let hash = name.utf8.reduce(UInt64(0xcbf2_9ce4_8422_2325)) { ($0 ^ UInt64($1)) &* 0x100_0000_01b3 }
        return "00000000-0000-4000-9000-\(hex(hash & 0xffff_ffff_ffff, digits: 12))"
    }

    private static func hex(_ value: UInt64, digits: Int) -> String {
        let text = String(value, radix: 16)
        return String(repeating: "0", count: max(0, digits - text.count)) + text
    }

    // MARK: Sessions

    static func repo(url: String = "https://github.com/sudoanmol/cloud-swe", base: Bool = true) -> Repo {
        Repo(url: url, path: String(url.split(separator: "/").last ?? "repo"), base: base)
    }

    /// `owner/repo` for a repository's URL.
    static func repoName(_ url: String) -> String {
        url.split(separator: "/").suffix(2).joined(separator: "/")
    }

    /// The title a first message gives a session.
    static func title(from message: String) -> String {
        let line = message.trimmingCharacters(in: .whitespacesAndNewlines).prefix { !$0.isNewline }
        return String(line.prefix(SessionLimits.title)).trimmingCharacters(in: .whitespaces)
    }

    static func model(_ choice: ModelChoice = opus(.medium)) -> SessionModel {
        SessionModel(provider: choice.provider.rawValue, id: choice.id, effort: Open(choice.effort ?? .default))
    }

    static func opus(_ effort: ThinkingEffort? = nil) -> ModelChoice {
        ModelChoice(provider: .anthropic, id: "claude-opus-5-6", effort: effort)
    }

    static func sonnet(_ effort: ThinkingEffort? = nil) -> ModelChoice {
        ModelChoice(provider: .anthropic, id: "claude-sonnet-5-6", effort: effort)
    }

    /// Gemini 4 Carbon, which takes no effort above high.
    static func carbon(_ effort: ThinkingEffort? = nil) -> ModelChoice {
        ModelChoice(provider: .google, id: "gemini-4-carbon", effort: effort)
    }

    /// The server's list (`protocol/src/models.ts`), with the providers in `configured` as the ones that have a key.
    static func models(configured: Set<ModelProvider>) -> ListModelsResponse {
        let efforts = ThinkingEffort.allCases.map(\.rawValue)
        let listed: [(ModelProvider, [(id: String, name: String, window: Int, efforts: Int)])] = [
            (.anthropic, [
                ("claude-opus-5-6", "Claude Opus 5.6", 400_000, 5), ("claude-fable-5-2", "Claude Fable 5.2", 400_000, 5),
                ("claude-sonnet-5-6", "Claude Sonnet 5.6", 400_000, 5), ("claude-haiku-5-5", "Claude Haiku 5.5", 400_000, 5),
            ]),
            (.google, [
                ("gemini-4-carbon", "Gemini 4 Carbon", 400_000, 3), ("gemini-helium", "Gemini Helium", 400_000, 4),
                ("gemini-4-neon", "Gemini 4 Neon", 400_000, 4),
            ]),
            (.openai, [("gpt-6.3-astra", "GPT-6.3 Astra", 272_000, 5), ("gpt-6.2-sol", "GPT-6.2 Sol", 272_000, 5)]),
        ]
        return ListModelsResponse(providers: listed.map { provider, models in
            .init(
                provider: provider.rawValue, configured: configured.contains(provider),
                models: models.map {
                    .init(id: $0.id, name: $0.name, contextWindow: $0.window, efforts: Array(efforts.prefix($0.efforts)))
                })
        })
    }

    static func usage(totalTokens: Int = 184_000, cost: Double = 1.42) -> SessionUsage {
        SessionUsage(
            input: totalTokens / 20, output: totalTokens / 10, cacheRead: totalTokens * 3 / 4,
            cacheWrite: totalTokens / 10, totalTokens: totalTokens,
            cost: .init(
                input: cost * 0.1, output: cost * 0.5, cacheRead: cost * 0.2, cacheWrite: cost * 0.2, total: cost))
    }

    static func session(
        id: SessionID? = nil, title: String? = "Retry Git proxy pushes on 429",
        activeConversationId: ConversationID = "1", model: SessionModel = Sample.model(),
        workspace: Workspace.State = .running, environment: String? = "staging", run: RunState = .idle,
        compaction: CompactionState? = nil, compactionFailure: CompactionFailure? = nil, pending: [PendingInput] = [],
        repos: [Repo] = [Sample.repo()], questions: [Question] = [], secretRequests: [SecretRequest] = [],
        todos: [Todo] = [], backgroundCommands: [BackgroundCommand] = [], usage: SessionUsage = Sample.usage(),
        archivedAt: Date? = nil, createdAt: Date? = nil, updatedAt: Date = Sample.now
    ) -> Session {
        let id = id ?? SessionID(uuid(for: title ?? "untitled"))
        return Session(
            id: id, title: title, activeConversationId: activeConversationId, model: model,
            workspace: Workspace(id: WorkspaceID(uuid(for: "workspace \(id)")), state: Open(workspace)),
            environment: environment, run: run, compaction: compaction, compactionFailure: compactionFailure,
            pending: pending, repos: repos, questions: questions, secretRequests: secretRequests, todos: todos,
            backgroundCommands: backgroundCommands, usage: usage, archivedAt: archivedAt,
            createdAt: createdAt ?? updatedAt, updatedAt: updatedAt)
    }

    /// A list row. Its ID comes from the title, as `session(title:)`'s does. `repo` is `owner/repo`.
    static func summary(
        id: SessionID? = nil, title: String? = "Retry Git proxy pushes on 429",
        preview: String? = "Backoff is in. Running the proxy tests against it now.",
        run: RunState = .completed("run-1"), openRequests: Int = 0, activeConversationId: ConversationID = "1",
        repo: String? = "sudoanmol/cloud-swe", archivedAt: Date? = nil, createdAt: Date? = nil,
        updatedAt: Date = Sample.now
    ) -> SessionSummary {
        SessionSummary(
            id: id ?? SessionID(uuid(for: title ?? "untitled")), title: title, preview: preview, run: run,
            openRequests: openRequests, activeConversationId: activeConversationId,
            baseRepo: repo.map { .init(url: "https://github.com/\($0)", name: $0) }, archivedAt: archivedAt,
            createdAt: createdAt ?? updatedAt, updatedAt: updatedAt)
    }

    static func failure(
        _ code: RunFailureCode = .auth, message: String = "the model key was rejected", run: RunID = "run-1"
    ) -> RunState {
        .failed(.init(runId: run, code: Open(code), message: message))
    }

    static func pendingInput(
        _ text: String = "Cap the wait at 60 seconds.", mode: MessageMode = .steer,
        status: PendingInput.Status = .queued, run: RunID = "run-2", attachments: [AttachmentID] = []
    ) -> PendingInput {
        PendingInput(
            operationId: OperationID(uuid(for: "operation \(run)")), runId: run, mode: Open(mode), status: Open(status),
            text: text, attachments: attachments)
    }

    // MARK: Transcript

    static func user(
        _ text: String = "Pushes fail on GitHub 429s. Add a retry with backoff to the proxy push path and cover it with a test.",
        id: EntryID = "1", images: [AttachmentID] = [], at date: Date = Sample.ago(minutes: 2),
        sent: Entry.Message.Sent? = nil
    ) -> Entry {
        let blocks = images.map { ContentBlock.image(ImageRef(attachmentId: $0, mediaType: Open(.png))) }
        return Entry(
            id: id, createdAt: date,
            body: .message(
                .init(role: Open(.user), content: [.text(text)] + blocks, status: Open(.committed), sent: sent)))
    }

    static func assistant(
        _ text: String? = "I'll find where the proxy forwards pushes, then wrap the upstream call in a bounded retry.",
        reasoning: String? = nil, calls: [ContentBlock.ToolCall] = [], id: EntryID = "2",
        status: Entry.Message.Status = .committed, at date: Date = Sample.ago(minutes: 1.8)
    ) -> Entry {
        let content =
            (reasoning.map { [ContentBlock.reasoning($0)] } ?? []) + (text.map { [ContentBlock.text($0)] } ?? [])
            + calls.map(ContentBlock.toolCall)
        return Entry(
            id: id, createdAt: date,
            body: .message(.init(role: Open(.assistant), content: content, status: Open(status))))
    }

    static func toolActivity(
        _ name: String = "bash", arguments: [String: JSONValue] = ["command": .string("pnpm --filter server test proxy")],
        outcome: ToolOutcome = .succeeded(output: Sample.testOutput), callID: ToolCallID = "toolu_1",
        details: JSONValue? = nil, nestedCalls: [NestedCallSummary] = [], images: [ImageRef] = []
    ) -> ToolActivity {
        ToolActivity(
            toolCallId: callID, parentToolCallId: nil, taskId: nil, name: name, arguments: arguments, outcome: outcome,
            structuredOutput: nil, details: details, nestedCalls: nestedCalls, images: images)
    }

    /// A committed tool call. Its call ID comes from the entry ID.
    static func tool(
        _ name: String = "bash", arguments: [String: JSONValue] = ["command": .string("pnpm --filter server test proxy")],
        outcome: ToolOutcome = .succeeded(output: Sample.testOutput), id: EntryID = "3", details: JSONValue? = nil,
        nestedCalls: [NestedCallSummary] = [], images: [ImageRef] = [], at date: Date = Sample.ago(minutes: 1.5)
    ) -> Entry {
        Entry(
            id: id, createdAt: date,
            body: .tool(
                toolActivity(
                    name, arguments: arguments, outcome: outcome, callID: ToolCallID("toolu_\(id)"), details: details,
                    nestedCalls: nestedCalls, images: images)))
    }

    /// One outcome of each kind, in the order `ToolOutcome` declares them.
    static let outcomes: [ToolOutcome] = [
        .unavailable(reason: "The result is no longer kept."),
        .pending,
        .running(output: "> node --test test/proxy.test.ts"),
        .succeeded(output: testOutput),
        .failed(.init(message: "Command exited with code 2", output: "proxy.ts(44,7): error TS2304: Cannot find name 'retry'.")),
        .interrupted(.init(reason: "The run was stopped.", output: nil)),
        .uncertain(.init(operationId: OperationID(uuid(700)), reason: "We can't tell if it finished.", output: nil)),
    ]

    static let testOutput = """
        > server@0.0.0 test
        > node --test test/proxy.test.ts

        ✔ forwards a push upstream 38ms
        ✔ retries a 429 twice, then succeeds 412ms
        ✔ retries a 503 with jittered backoff 388ms
        ✔ gives up after 60 s with a 503 21ms
        ✔ sends a push over 32 MiB once 64ms
        ✔ refuses a push to main 9ms
        ℹ tests 6
        ℹ pass 6
        ℹ fail 0
        ℹ duration_ms 14193
        """

    static func live(
        _ text: String? = nil, tools: [ToolActivity] = [Sample.toolActivity(outcome: .running(output: nil))],
        toolsTruncated: Bool = false, at date: Date = Sample.ago(minutes: 0.2)
    ) -> LiveState {
        LiveState(
            message: text.map { .init(createdAt: date, content: [.text($0)]) }, tools: tools,
            toolsTruncated: toolsTruncated)
    }

    // MARK: Requests

    static func questionItem(
        _ question: String = "How should the test fake time?", header: String = "Fake clock",
        options: [(label: String, description: String)] = [
            ("node:test mock timers", "Recommended. Built into the runner we use, no new dependency."),
            ("Inject a clock", "A cleaner seam, but it changes the lifecycle module."),
        ], multiSelect: Bool = false
    ) -> QuestionItem {
        QuestionItem(
            question: question, header: header,
            options: options.map { .init(label: $0.label, description: $0.description, preview: nil) },
            multiSelect: multiSelect)
    }

    static let secondQuestionItem = questionItem(
        "Keep the old real-timer test?", header: "Old test",
        options: [("No, replace it", "One deterministic test."), ("Keep both", "The old one stays flaky.")])

    static func question(
        id: QuestionID = QuestionID(Sample.uuid(100)),
        items: [QuestionItem] = [Sample.questionItem(), Sample.secondQuestionItem],
        state: Question.State = .pending, createdAt: Date = Sample.ago(minutes: 4)
    ) -> Question {
        Question(id: id, questions: items, createdAt: createdAt, state: state)
    }

    /// How most APIs take a key.
    static let header = "Authorization"
    static let format = "Bearer {key}"

    static func secretRequest(
        id: SecretRequestID = SecretRequestID(Sample.uuid(200)), environment: String = "staging",
        name: String = "STRIPE_API_KEY", hosts: [String] = ["api.stripe.com"],
        saved: Bool? = nil, reason: String = "To call Stripe's test API from the checkout route.",
        state: SecretRequest.State = .pending,
        createdAt: Date = Sample.ago(minutes: 2)
    ) -> SecretRequest {
        SecretRequest(
            id: id, environment: environment, name: name, hosts: hosts, header: header, format: format, saved: saved,
            reason: reason, state: Open(state), createdAt: createdAt, decidedAt: state == .pending ? nil : now)
    }

    static func todo(
        _ id: Int = 1, _ subject: String = "Retry 429 and 5xx with jittered backoff",
        status: Todo.Status = .inProgress, activeForm: String? = nil, blockedBy: [Int] = []
    ) -> Todo {
        Todo(
            id: id, subject: subject, description: nil, activeForm: activeForm, status: Open(status),
            blockedBy: blockedBy)
    }

    static let todos = [
        todo(1, "Find the push path in the Git proxy", status: .completed),
        todo(2),
        todo(3, "Cover it in proxy.test.ts", status: .pending, blockedBy: [2]),
    ]

    // MARK: Background commands

    static func backgroundCommand(
        _ command: String = "pnpm dev", state: BackgroundCommand.State = .running(stopping: false),
        startedAt: Date = Sample.ago(minutes: 12), conversation: ConversationID = "1"
    ) -> BackgroundCommand {
        BackgroundCommand(
            id: BackgroundCommandID(uuid(for: command)), command: command, cwd: "/home/user/cloud-swe",
            conversationId: conversation, startedAt: startedAt, checkedAt: ago(minutes: 0.5), state: state)
    }

    static func exited(
        code: Int = 0, termination: BackgroundCommand.Exited.Termination = .exit, at date: Date = Sample.ago(minutes: 2)
    ) -> BackgroundCommand.State {
        .exited(
            .init(
                exitCode: code, termination: Open(termination), stoppedBy: termination == .stopped ? Open(.user) : nil,
                endedAt: date))
    }

    /// The five background commands: two running, three ended.
    static let backgroundCommands = [
        backgroundCommand(),
        backgroundCommand("pnpm test --watch", startedAt: ago(minutes: 3)),
        backgroundCommand("pnpm build", state: exited(), startedAt: ago(minutes: 5)),
        backgroundCommand("pnpm lint", state: exited(code: 1, at: ago(minutes: 8)), startedAt: ago(minutes: 9)),
        backgroundCommand(
            "node scripts/seed.mjs",
            state: .lost(.init(reason: "we can't tell if it finished", endedAt: ago(minutes: 20))),
            startedAt: ago(minutes: 25)),
    ]

    static func backgroundOutput(
        _ text: String = Sample.testOutput, command: BackgroundCommand = Sample.backgroundCommand(), offset: Int = 0
    ) -> BackgroundOutput {
        BackgroundOutput(
            command: command, live: command.isOpen, offset: offset, outputBytes: offset + text.utf8.count,
            skippedBytes: offset, text: text)
    }

    // MARK: Account

    static func credential(
        _ source: ModelCredentialSource = .client, for provider: ModelProvider = .anthropic
    ) -> ModelCredentialStatus {
        ModelCredentialStatus(
            provider: provider.rawValue, source: Open(source), configured: source == .client || source == .server)
    }

    static func variable(_ value: String, at date: Date = Sample.ago(days: 3)) -> EnvironmentView.Variable {
        .init(value: value, updatedAt: date, updatedBy: .client)
    }

    static func networkSecret(_ hosts: [String], at date: Date = Sample.ago(days: 3)) -> EnvironmentView.NetworkSecret {
        .init(hosts: hosts, header: header, format: format, updatedAt: date)
    }

    static func environment(
        _ name: String = "staging",
        variables: [String: EnvironmentView.Variable] = [
            "NODE_ENV": Sample.variable("staging"), "API_BASE_URL": Sample.variable("api.staging.store.dev"),
        ],
        secrets: [String: EnvironmentView.NetworkSecret] = [
            "STRIPE_API_KEY": Sample.networkSecret(["api.stripe.com"]),
            "SENTRY_AUTH_TOKEN": Sample.networkSecret(["sentry.io", "us.sentry.io"]),
            "OPENAI_API_KEY": Sample.networkSecret([]),
        ], at date: Date = Sample.ago(days: 20)
    ) -> EnvironmentView {
        EnvironmentView(name: name, variables: variables, networkSecrets: secrets, createdAt: date, updatedAt: date)
    }

    // MARK: Files and changes

    static func file(_ path: String, kind: FileEntry.Kind = .file, size: Int = 4096) -> FileEntry {
        FileEntry(name: String(path.split(separator: "/").last ?? ""), path: path, kind: Open(kind), size: size)
    }

    static func folder(_ path: String) -> FileEntry { file(path, kind: .directory) }

    static func directory(
        _ path: String = "cloud-swe",
        entries: [FileEntry] = [
            Sample.folder("cloud-swe/server"), Sample.folder("cloud-swe/protocol"), Sample.folder("cloud-swe/docs"),
            Sample.file("cloud-swe/package.json", size: 1290), Sample.file("cloud-swe/README.md", size: 6120),
        ], truncated: Bool = false
    ) -> DirectoryListing {
        DirectoryListing(path: path, entries: entries, truncated: truncated)
    }

    static let proxySource = """
        import { retry } from './retry'

        const RETRY_ON = [429, 502, 503]

        export async function push(req: Request) {
          const url = upstream(req)
          return retry(() => fetch(url, init), {
            attempts: 4,
            baseMs: 250,
            retryOn: RETRY_ON,
          })
        }

        function upstream(req: Request) {
          const { pathname } = new URL(req.url)
          return `https://github.com${pathname}`
        }

        function backoff(attempt: number) {
          const cap = 250 * 2 ** attempt
          return Math.random() * cap
        }
        """

    /// `proxy.ts` as the file view shows it, from line 36.
    static func fileContent(
        _ path: String = "cloud-swe/server/src/git/proxy.ts",
        kind: FileContent.Kind = .text(String(repeating: "\n", count: 35) + Sample.proxySource), size: Int? = nil
    ) -> FileContent {
        let bytes: Int = if case .text(let text) = kind { text.utf8.count } else { 38 * 1_048_576 }
        return FileContent(path: path, size: size ?? bytes, kind: kind)
    }

    static let proxyPatch = """
        diff --git a/server/src/git/proxy.ts b/server/src/git/proxy.ts
        --- a/server/src/git/proxy.ts
        +++ b/server/src/git/proxy.ts
        @@ -41,4 +41,7 @@ export async function push
           const url = upstream(req)
        -  const res = await fetch(url, init)
        -  return res
        +  return retry(() => fetch(url, init), {
        +    attempts: 4,
        +    baseMs: 250,
        +    retryOn: [429, 502, 503],
        +  })
         }
        @@ -88,0 +92,4 @@
        +function backoff(attempt: number) {
        +  const cap = 250 * 2 ** attempt
        +  return Math.random() * cap
        +}
        """

    static func fileChange(
        _ path: String = "server/src/git/proxy.ts", status: FileChangeStatus = .modified, added: Int? = 38,
        removed: Int? = 6, patch: String? = Sample.proxyPatch, patchTruncated: Bool = false
    ) -> FileChange {
        FileChange(
            path: path, oldPath: nil, status: Open(status), added: added, removed: removed, binary: added == nil,
            patch: patch, patchTruncated: patchTruncated)
    }

    static func changes(
        repo: String = "cloud-swe", scope: ChangesScope = .branch,
        files: [FileChange] = [
            Sample.fileChange(),
            Sample.fileChange("server/test/proxy.test.ts", status: .added, added: 44, removed: 0, patch: nil),
            Sample.fileChange("docs/architecture.md", added: 4, removed: 6, patch: nil),
        ], truncated: Bool = false
    ) -> Changes {
        Changes(
            repo: repo, scope: Open(scope), base: .init(ref: "origin/main", sha: "9f2c1e7a4b8d"), head: "3a71d05c9e42",
            files: files,
            totals: .init(
                files: files.count, added: files.reduce(0) { $0 + ($1.added ?? 0) },
                removed: files.reduce(0) { $0 + ($1.removed ?? 0) }),
            truncated: truncated)
    }

    static func gitRefs(
        repo: String = "cloud-swe", branch: String? = "retry-429",
        refs: [GitRefs.Ref] = [
            .init(name: "origin/main", remote: true, sha: "9f2c1e7a4b8d"),
            .init(name: "main", remote: false, sha: "9f2c1e7a4b8d"),
            .init(name: "origin/staging", remote: true, sha: "51be0d93a6f1"),
        ],
        commits: [GitRefs.Commit] = [
            .init(
                sha: "3a71d05c9e42", subject: "Retry 429 and 5xx with jittered backoff", author: "Cloud SWE",
                committedAt: Sample.ago(minutes: 6)),
            .init(
                sha: "9f2c1e7a4b8d", subject: "Refuse a push to main", author: "Cloud SWE",
                committedAt: Sample.ago(days: 1)),
        ]
    ) -> GitRefs {
        GitRefs(
            repo: repo, head: .init(branch: branch, sha: commits.first?.sha), defaultBase: "origin/main", refs: refs,
            commits: commits)
    }
}

/// Sample and test code writes IDs as literals: `.running("run-1")`.
nonisolated extension Identifier: ExpressibleByStringLiteral {
    init(stringLiteral value: String) {
        self.init(value)
    }
}
#endif
