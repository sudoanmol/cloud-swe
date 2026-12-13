import Foundation

/// The messages this chat steered into a running turn since the app launched, so the transcript can show each one
/// from the moment Send is pressed and badge it "Steer" once read. The server's entries don't say how a message was
/// sent, so nothing older than the launch is known.
nonisolated struct SteerLog: Hashable, Sendable {
    struct Steer: Hashable, Sendable {
        let operationId: OperationID
        let conversation: ConversationRef
        let text: String
        let images: [AttachmentID]
        /// The newest entry when it was sent or first seen: its own entry comes after.
        let after: EntryID?
        /// The server took it: the outbox has its answer, or the session listed it.
        var accepted: Bool
    }

    private(set) var steers: [Steer] = []

    /// A steer just sent from this phone.
    mutating func record(_ submission: ComposerSubmission, to conversation: ConversationRef, after: EntryID?) {
        steers.append(
            Steer(
                operationId: submission.operationId, conversation: conversation, text: submission.text,
                images: submission.images.map(\.id), after: after, accepted: false))
    }

    /// A queued message sent again as a steer. Its images are the session's already, so the request names them.
    mutating func record(_ request: SubmitMessageRequest, to conversation: ConversationRef, after: EntryID?) {
        steers.append(
            Steer(
                operationId: request.operationId, conversation: conversation, text: request.text,
                images: request.attachments ?? [], after: after, accepted: false))
    }

    mutating func accept(_ operation: OperationID) {
        guard let index = steers.firstIndex(where: { $0.operationId == operation }) else { return }
        steers[index].accepted = true
    }

    /// Steers taken back, discarded or refused: their bubbles leave the chat.
    mutating func forget(_ operations: some Sequence<OperationID>) {
        let gone = Set(operations)
        steers.removeAll { gone.contains($0.operationId) }
    }

    /// Adds the steers the session lists as waiting that this phone didn't send (another device, or before a
    /// relaunch), so each stays one bubble when the model reads it. The server's own steers (a question's answer, a
    /// secret request's outcome) have their own rows.
    mutating func note(_ pending: [PendingInput], in conversation: ConversationRef, newest: EntryID?) {
        for input in pending where input.mode.known == .steer && input.status.known != .running {
            guard !steers.contains(where: { $0.operationId == input.operationId }),
                !QuestionAnswers.isAnswer(input.text), !SecretRequestOutcomes.isOutcome(input.text)
            else { continue }
            steers.append(
                Steer(
                    operationId: input.operationId, conversation: conversation, text: input.text,
                    images: input.attachments, after: newest, accepted: true))
        }
    }
}

extension ComposerModel {
    /// What the chat's transcript needs to show this chat's steers, and to take one back from its bubble.
    func steering(in context: ComposerContext) -> ChatSteering {
        ChatSteering(
            steers: steers(in: context),
            takeBack: { [weak self] operation in
                guard let input = context.pending.first(where: { $0.operationId == operation }) else { return }
                self?.takeBack(input, in: context)
            },
            discard: { [weak self] operation in
                guard let input = context.pending.first(where: { $0.operationId == operation }) else { return }
                self?.discard(input, in: context)
            },
            note: { [weak self] pending, newest in
                guard let conversation = context.conversation else { return }
                self?.steerLog.note(pending, in: conversation, newest: newest)
            })
    }

    /// This conversation's steers and where each stands. One being taken back or discarded is hidden at once, as
    /// its strip was.
    func steers(in context: ComposerContext) -> [TranscriptSteer] {
        guard case .chat(let outbox, _) = target, let conversation = context.conversation else { return [] }
        // By the message each item sends: a steer-now's item is its cancel's, and its steer is the message after it.
        let items = Dictionary(
            outbox.pending(for: conversation.session).compactMap { item in item.message.map { ($0.operationId, item) } },
            uniquingKeysWith: { first, _ in first })
        return steerLog.steers.filter { $0.conversation == conversation }.compactMap { steer in
            let input = context.pending.first { $0.operationId == steer.operationId }
            if let input, cancels[input.runId] != nil || withdrawn.contains(input.runId) { return nil }
            let state: TranscriptSteer.State =
                if let item = items[steer.operationId] {
                    switch sendingStatus(of: item, images: steer.images.count) {
                    case .uploading(let done, let total): .uploading(done: done, of: total)
                    case .noAnswer: .noAnswer
                    case .sending, .goingBack: .sending
                    }
                } else if let input {
                    input.status.known == .running ? .read : .waiting
                } else {
                    steer.accepted ? .unlisted : .sending
                }
            return TranscriptSteer(
                operationId: steer.operationId, text: steer.text, images: steer.images, after: steer.after,
                state: state)
        }
    }
}

/// A chat's steers for its transcript, and what a steer's bubble can do. The gallery and a new chat pass none.
struct ChatSteering {
    var steers: [TranscriptSteer] = []
    /// A waiting steer, by its operation ID, back into the composer; if the model read it first, nothing comes back.
    var takeBack: (OperationID) -> Void = { _ in }
    /// A waiting steer, by its operation ID, withdrawn and dropped.
    var discard: (OperationID) -> Void = { _ in }
    /// Told when the session's waiting messages change, with the chat's newest entry then.
    var note: ([PendingInput], EntryID?) -> Void = { _, _ in }
}
