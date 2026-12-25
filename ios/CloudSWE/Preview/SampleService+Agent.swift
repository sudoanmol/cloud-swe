#if DEBUG
import Foundation
import Synchronization

/// The server's side of a new chat, played for the sample app (`-sample 1`) so a chat can be started and watched end
/// to end on the Simulator. Tests leave it off: their sample service never acts on its own.
nonisolated extension SampleService {
    /// Creating a chat takes three seconds, as provisioning its sandbox does, and the chat starts with its sandbox
    /// running. A message that starts a run plays `SampleAgent.script` in real time: a thought streams, calls run in
    /// groups, words come between them, and the answer streams last, a beat (`pace`) apart. A message sent meanwhile
    /// steers: it waits in `pending` for two seconds, then the model reads it, and the run answers once no steer waits.
    func actLikeTheServer() {
        onEvery(.createSession, .delay(.seconds(3)))
        box.withLock { $0.pace = .milliseconds(900) }
    }

    /// Reads a waiting steer, as the agent does at its next step: its entry lands, marked steered as the server marks
    /// it, then the session stops listing it.
    func read(steer operation: OperationID, in conversation: ConversationRef) {
        guard box.withLock({ $0.pace }) != nil else { return }
        Task {
            try await Task.sleep(for: .seconds(2))
            try box.withLock { box in
                let session = try box.state.session(conversation.session)
                guard let input = session.pending.first(where: { $0.operationId == operation }) else { return }
                let entry = Sample.user(
                    input.text, id: box.state.nextEntryID, images: input.attachments, at: box.now,
                    sent: .init(operationId: operation, steered: true))
                box.commit([entry], to: conversation)
                try box.change(conversation.session) { session in
                    session.pending.removeAll { $0.operationId == operation }
                }
            }
        }
    }

    /// Plays the run a message started, if the sample plays the agent. It stops where it is once the run isn't going.
    func reply(to run: RunID, in conversation: ConversationRef) {
        guard let pace = box.withLock({ $0.pace }) else { return }
        let agent = SampleAgent(service: self, run: run, conversation: conversation, pace: pace)
        guard (try? agent.act { _ in }) != nil else { return }
        Task {
            do {
                for beat in SampleAgent.script { try await agent.play(beat) }
            } catch {
                emit(.live(.idle), to: conversation)
            }
        }
    }
}

/// One run of the script, on the sample service.
nonisolated private struct SampleAgent {
    enum Beat {
        /// A thought streams, then commits with the message after it.
        case think(String)
        /// Words between calls stream and commit.
        case say(String)
        /// Calls run together and commit one by one.
        case call([ToolActivity])
        /// The answer streams once no steer waits, and the run completes.
        case answer(String)
    }

    static let script: [Beat] = [
        .think(
            """
            **Reading the code first**

            The sample has no sandbox, so I'll walk through what the agent would do: read the file the request names, \
            look for where it gives up, then change it and run its tests.
            """),
        .call([
            Sample.toolActivity(
                "read", arguments: ["path": .string("server/src/git/proxy.ts")], outcome: .succeeded(output: nil)),
            Sample.toolActivity(
                arguments: ["command": .string("rg -n \"push\" server/src/git")], outcome: .succeeded(output: "")),
            Sample.toolActivity(
                arguments: ["command": .string("git log --oneline -3")], outcome: .succeeded(output: "")),
        ]),
        .say("The proxy forwards once. I'll wrap the call in `retry()` and run its tests."),
        .think("**Choosing the backoff**\n\nThree tries, doubling from one second, keeps a push under ten seconds."),
        .call([
            Sample.toolActivity(
                "edit", arguments: ["path": .string("server/src/git/proxy.ts")], outcome: .succeeded(output: nil),
                details: .object(["patch": .string(TranscriptSamples.patch(added: 24, removed: 3))])),
            Sample.toolActivity(),
        ]),
        .answer(
            "This is the sample app, so nothing ran. On the real server the agent works like this, in the sandbox: "
                + "it thinks, runs tools, and answers here."),
    ]

    let service: SampleService
    let run: RunID
    let conversation: ConversationRef
    let pace: Duration

    /// Changes the chat while the run is going; throws once it stopped.
    @discardableResult
    func act<Value: Sendable>(_ change: (inout SampleBox) throws -> Value) throws -> Value {
        try service.box.withLock { box in
            guard try box.state.session(conversation.session).run == .running(run) else { throw CancellationError() }
            return try change(&box)
        }
    }

    func play(_ beat: Beat) async throws {
        switch beat {
        case .think(let thought):
            try await stream(thought, as: ContentBlock.reasoning)
        case .say(let words):
            try await stream(words, as: ContentBlock.text)
            try act { commit(words, in: &$0) }
        case .call(let calls):
            try await call(calls)
        case .answer(let answer):
            while try act({ try !$0.state.session(conversation.session).pending.isEmpty }) {
                try await Task.sleep(for: .milliseconds(500))
            }
            try await stream(answer, as: ContentBlock.text)
            try act { box in
                commit(answer, in: &box)
                let now = box.now
                try box.change(conversation.session) { session in
                    session.run = .completed(run)
                    session.updatedAt = now
                }
            }
        }
    }

    /// Streams text into the live message a few words at a time, as the server's do.
    private func stream(_ text: String, as block: (String) -> ContentBlock) async throws {
        let words = text.split(separator: " ", omittingEmptySubsequences: false)
        let start = try act { $0.now }
        let step = max(1, words.count / 8)
        for end in stride(from: step, through: words.count + step - 1, by: step) {
            try await Task.sleep(for: pace / 6)
            let content = [block(words.prefix(end).joined(separator: " "))]
            let live = LiveState(message: .init(createdAt: start, content: content), tools: [])
            try act { $0.setLive(live, in: conversation) }
        }
        try await Task.sleep(for: pace / 2)
    }

    /// The calls' message commits, they run together, and each result lands in turn.
    private func call(_ script: [ToolActivity]) async throws {
        let calls = try act { box in script.map { ($0, ToolCallID("toolu_s\(box.nextNumber())")) } }
        let running = calls.map { call, id in
            Sample.toolActivity(
                call.name, arguments: call.arguments ?? [:], outcome: .running(output: nil), callID: id,
                details: call.details)
        }
        // The message and the calls it started arrive together, so the thought never shows twice.
        try act { box in commit(nil, starting: running, in: &box) }
        for (index, (call, id)) in calls.enumerated() {
            try await Task.sleep(for: pace)
            try act { box in
                let done = Sample.toolActivity(
                    call.name, arguments: call.arguments ?? [:], outcome: call.outcome, callID: id,
                    details: call.details)
                box.commit([Entry(id: box.state.nextEntryID, createdAt: box.now, body: .tool(done))], to: conversation)
                box.setLive(Sample.live(tools: Array(running.dropFirst(index + 1))), in: conversation)
            }
        }
    }

    /// Commits the message streaming now, dated when it started, as the server's is, with the thought it opened with.
    private func commit(_ words: String?, starting tools: [ToolActivity] = [], in box: inout SampleBox) {
        let live = box.state.live[conversation]?.message
        let thought: String? = if case .reasoning(let thought)? = live?.content.first { thought } else { nil }
        let calls = tools.map {
            ContentBlock.ToolCall(toolCallId: $0.id, name: $0.name, arguments: $0.arguments ?? [:])
        }
        let message = Sample.assistant(
            words, reasoning: thought, calls: calls, id: box.state.nextEntryID, at: live?.createdAt ?? box.now)
        box.commit([message], to: conversation)
        box.setLive(Sample.live(tools: tools), in: conversation)
    }
}
#endif
