#if DEBUG
import Foundation
import Synchronization

/// The server's side of a new chat, played for the sample app (`-sample 1`) so a chat can be started and watched end
/// to end on the Simulator. Tests leave it off: their sample service never acts on its own.
nonisolated extension SampleService {
    /// Creating a chat takes `creation`, as provisioning its sandbox does, and the chat starts with its sandbox
    /// running. A message that starts a run is answered after `thinking`, and the run completes. A message sent
    /// meanwhile steers: it waits in `pending` for `reading`, then the model reads it, and the run answers once no
    /// steer waits. `thinking` leaves time to type one.
    func actLikeTheServer(
        creation: Duration = .seconds(3), thinking: Duration = .seconds(6), reading: Duration = .seconds(2)
    ) {
        onEvery(.createSession, .delay(creation))
        box.withLock {
            $0.playsAgent = true
            $0.thinking = thinking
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
                    input.text, id: box.state.nextEntryID, images: input.attachments, at: box.state.now,
                    sent: .init(operationId: operation, steered: true))
                box.commit([entry], to: conversation)
                _ = try? box.change(conversation.session) { session in
                    session.pending.removeAll { $0.operationId == operation }
                }
            }
        }
    }

    /// Answers the run a message started, if the sample plays the agent and the run is still going by then.
    func reply(to run: RunID, in conversation: ConversationRef) {
        guard let thinking = box.withLock({ $0.playsAgent ? $0.thinking : nil }) else { return }
        Task {
            guard (try? await Task.sleep(for: thinking)) != nil else { return }
            // A steer still waiting is read first; the run answers after it.
            while box.withLock({ (try? $0.state.session(conversation.session))?.pending.isEmpty == false }) {
                guard (try? await Task.sleep(for: .milliseconds(500))) != nil else { return }
            }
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
