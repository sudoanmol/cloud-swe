#if DEBUG
import Foundation
import Synchronization

/// The server's side of a new chat, played for the sample app (`-sample 1`) so a chat can be started and watched end
/// to end on the Simulator. Tests leave it off: their sample service never acts on its own.
nonisolated extension SampleService {
    /// Creating a chat takes `creation`, as provisioning its sandbox does, and the chat starts with its sandbox
    /// running. A message that starts a run plays `SampleAgentScript` in real time: a thought streams, calls run in
    /// groups, words come between them, and the answer streams last, a beat (`pace`) apart. A message sent meanwhile
    /// steers: it waits in `pending` for `reading`, then the model reads it, and the run answers once no steer waits.
    func actLikeTheServer(
        creation: Duration = .seconds(3), pace: Duration = .milliseconds(900), reading: Duration = .seconds(2)
    ) {
        onEvery(.createSession, .delay(creation))
        box.withLock {
            $0.playsAgent = true
            $0.pace = pace
            $0.reading = reading
        }
    }

    /// Reads a waiting steer, as Pi does at its next step: its entry lands, marked steered as the server marks it,
    /// then the session stops listing it.
    func read(steer operation: OperationID, in conversation: ConversationRef) {
        guard let reading = box.withLock({ $0.playsAgent ? $0.reading : nil }) else { return }
        Task {
            guard (try? await Task.sleep(for: reading)) != nil else { return }
            box.withLock { box in
                guard let session = try? box.state.session(conversation.session),
                    let input = session.pending.first(where: { $0.operationId == operation })
                else { return }
                // Read into the run that is going, as Pi takes a steer after a tool round.
                let entry = Sample.user(
                    input.text, id: box.state.nextEntryID, images: input.attachments, at: box.now,
                    sent: .init(operationId: operation, steered: true))
                box.commit([entry], to: conversation)
                _ = try? box.change(conversation.session) { session in
                    session.pending.removeAll { $0.operationId == operation }
                }
            }
        }
    }

    /// Plays the run a message started, if the sample plays the agent. It stops where it is once the run isn't going.
    func reply(to run: RunID, in conversation: ConversationRef) {
        guard let pace = box.withLock({ $0.playsAgent ? $0.pace : nil }) else { return }
        Task {
            let agent = SampleAgent(service: self, run: run, conversation: conversation, pace: pace)
            guard agent.isRunning else { return }
            for beat in SampleAgentScript.beats {
                guard await agent.play(beat) else {
                    emit(.live(.empty), to: conversation)
                    return
                }
            }
        }
    }
}

/// What the sample's agent does in a run, beat by beat.
nonisolated enum SampleAgentScript {
    enum Beat {
        /// A thought streams, then commits with the message after it.
        case think(String)
        /// Words between calls stream and commit.
        case say(String)
        /// Calls run together and commit one by one.
        case call([Call])
        /// The answer streams once no steer waits, and the run completes.
        case answer(String)
    }

    struct Call {
        let name: String
        let arguments: [String: JSONValue]
        let output: String?
        var details: JSONValue? = nil
    }

    static let beats: [Beat] = [
        .think(
            """
            **Reading the code first**

            The sample has no sandbox, so I'll walk through what the agent would do: read the file the request names, \
            look for where it gives up, then change it and run its tests.
            """),
        .call([
            Call(name: "read", arguments: ["path": .string("server/src/git/proxy.ts")], output: nil),
            Call(name: "bash", arguments: ["command": .string("rg -n \"push\" server/src/git")], output: ""),
            Call(name: "bash", arguments: ["command": .string("git log --oneline -3")], output: ""),
        ]),
        .say("The proxy forwards once. I'll wrap the call in `retry()` and run its tests."),
        .think("**Choosing the backoff**\n\nThree tries, doubling from one second, keeps a push under ten seconds."),
        .call([
            Call(
                name: "edit", arguments: ["path": .string("server/src/git/proxy.ts")], output: nil,
                details: .object(["patch": .string(TranscriptSamples.patch(added: 24, removed: 3))])),
            Call(name: "bash", arguments: ["command": .string("pnpm --filter server test proxy")], output: Sample.testOutput),
        ]),
        .answer(
            "This is the sample app, so nothing ran. On the real server the agent works like this, in the sandbox: "
                + "it thinks, runs tools, and answers here."),
    ]
}

/// One run of the script, on the sample service.
nonisolated private struct SampleAgent {
    let service: SampleService
    let run: RunID
    let conversation: ConversationRef
    let pace: Duration

    var isRunning: Bool {
        service.box.withLock { (try? $0.state.session(conversation.session))?.run == .running(run) }
    }

    /// Plays a beat; false once the run stopped.
    func play(_ beat: SampleAgentScript.Beat) async -> Bool {
        switch beat {
        case .think(let thought):
            return await stream(thought) { [.reasoning($0)] }
        case .say(let words):
            guard await stream(words, { [.text($0)] }) else { return false }
            service.box.withLock { box in
                guard (try? box.state.session(conversation.session))?.run == .running(run) else { return }
                box.commit([Sample.assistant(words, id: box.state.nextEntryID, at: started(box))], to: conversation)
                _ = box.absorb(.live(.empty), in: conversation)
                box.publish(.live(.empty), to: conversation)
            }
            return true
        case .call(let calls):
            return await call(calls)
        case .answer(let answer):
            // A steer still waiting is read first; the run answers after it.
            while service.box.withLock({ (try? $0.state.session(conversation.session))?.pending.isEmpty == false }) {
                guard await wait(.milliseconds(500)) else { return false }
            }
            guard await stream(answer, { [.text($0)] }) else { return false }
            return service.box.withLock { box in
                guard (try? box.state.session(conversation.session))?.run == .running(run) else { return false }
                box.commit([Sample.assistant(answer, id: box.state.nextEntryID, at: started(box))], to: conversation)
                _ = box.absorb(.live(.empty), in: conversation)
                box.publish(.live(.empty), to: conversation)
                let now = box.now
                _ = try? box.change(conversation.session) { session in
                    session.run = .completed(run)
                    session.updatedAt = now
                }
                return true
            }
        }
    }

    /// Streams text into the live message a few words at a time, as Pi's partials arrive.
    private func stream(_ text: String, _ content: (String) -> [ContentBlock]) async -> Bool {
        let words = text.split(separator: " ", omittingEmptySubsequences: false)
        let start = service.box.withLock { $0.now }
        let step = max(1, words.count / 8)
        for end in stride(from: step, through: words.count + step - 1, by: step) {
            guard await wait(pace / 6) else { return false }
            let partial = words.prefix(min(end, words.count)).joined(separator: " ")
            live(LiveState(message: .init(createdAt: start, content: content(partial)), tools: [], toolsTruncated: false))
        }
        return await wait(pace / 2)
    }

    /// The calls' message commits, they run together, and each result lands in turn.
    private func call(_ calls: [SampleAgentScript.Call]) async -> Bool {
        let ids = calls.map { _ in ToolCallID("toolu_s\(service.box.withLock { $0.nextNumber() })") }
        let tools = zip(calls, ids).map { call, id in
            Sample.toolActivity(
                call.name, arguments: call.arguments, outcome: .running(output: nil), callID: id, details: call.details)
        }
        // The message and the calls it started arrive together, so the thought never shows twice.
        service.box.withLock { box in
            guard (try? box.state.session(conversation.session))?.run == .running(run) else { return }
            let blocks = zip(calls, ids).map { ContentBlock.ToolCall(toolCallId: $1, name: $0.name, arguments: $0.arguments) }
            let message = Sample.assistant(
                nil, reasoning: lastThought(box), calls: blocks, id: box.state.nextEntryID, at: started(box))
            box.commit([message], to: conversation)
            let running = LiveState(message: nil, tools: tools, toolsTruncated: false)
            _ = box.absorb(.live(running), in: conversation)
            box.publish(.live(running), to: conversation)
        }
        for (index, call) in calls.enumerated() {
            guard await wait(pace) else { return false }
            commit { box in
                let tool = Sample.toolActivity(
                    call.name, arguments: call.arguments, outcome: .succeeded(output: call.output), callID: ids[index],
                    details: call.details)
                return [Entry(id: box.state.nextEntryID, createdAt: box.now, body: .tool(tool))]
            }
            live(LiveState(message: nil, tools: Array(tools.dropFirst(index + 1)), toolsTruncated: false))
        }
        return isRunning
    }

    /// When the message streaming now started: its entry carries that time, as the server's does.
    private func started(_ box: SampleBox) -> Date {
        box.state.live[conversation]?.message?.createdAt ?? box.now
    }

    /// The reasoning streaming now, which commits with the message it belongs to.
    private func lastThought(_ box: SampleBox) -> String? {
        guard case .reasoning(let thought)? = box.state.live[conversation]?.message?.content.first else { return nil }
        return thought
    }

    private func commit(_ entries: (SampleBox) -> [Entry]) {
        service.box.withLock { box in
            guard (try? box.state.session(conversation.session))?.run == .running(run) else { return }
            box.commit(entries(box), to: conversation)
        }
    }

    private func live(_ state: LiveState) {
        guard isRunning else { return }
        service.emit(.live(state), to: conversation)
    }

    private func wait(_ duration: Duration) async -> Bool {
        guard (try? await Task.sleep(for: duration)) != nil else { return false }
        return isRunning
    }
}

nonisolated extension LiveState {
    static let empty = LiveState(message: nil, tools: [], toolsTruncated: false)
}
#endif
