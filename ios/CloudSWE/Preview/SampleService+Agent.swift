#if DEBUG
import Foundation
import Synchronization

/// The server's side of a new chat, played for the sample app (`-sample 1`) so a chat can be started and watched end
/// to end on the Simulator. Tests leave it off: their sample service never acts on its own.
nonisolated extension SampleService {
    /// Creating a chat takes `creation`, as provisioning its sandbox does, and the chat starts with its sandbox
    /// running. A message that starts a run is answered after `thinking`, and the run completes.
    func actLikeTheServer(creation: Duration = .seconds(3), thinking: Duration = .seconds(2)) {
        onEvery(.createSession, .delay(creation))
        box.withLock {
            $0.playsAgent = true
            $0.thinking = thinking
        }
    }

    /// Answers the run a message started, if the sample plays the agent and the run is still going by then.
    func reply(to run: RunID, in conversation: ConversationRef) {
        guard let thinking = box.withLock({ $0.playsAgent ? $0.thinking : nil }) else { return }
        Task {
            guard (try? await Task.sleep(for: thinking)) != nil else { return }
            box.withLock { box in
                guard (try? box.state.session(conversation.session))?.run == .running(run) else { return }
                let reply = Sample.assistant(
                    "This is the sample app, so nothing ran. On the real server the agent works here, in the sandbox.",
                    id: box.state.nextEntryID, at: box.state.now)
                box.commit([reply], to: conversation)
                let now = box.state.now
                _ = try? box.change(conversation.session) { session in
                    session.run = .completed(run)
                    session.updatedAt = now
                }
            }
        }
    }
}
#endif
