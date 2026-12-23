import Foundation

/// The messages this phone steered into a running turn since the app launched, so the transcript can show each one
/// from the moment Send is pressed, before the session lists it. Once read, its entry says it was steered.
nonisolated struct SteerLog: Hashable, Sendable {
    struct Steer: Hashable, Sendable {
        let operationId: OperationID
        let conversation: ConversationRef
        let text: String
        let images: [AttachmentID]
        /// The server took it: the outbox has its answer, or the session listed it.
        var accepted: Bool
    }

    private(set) var steers: [Steer] = []

    mutating func record(_ request: SubmitMessageRequest, to conversation: ConversationRef) {
        steers.append(
            Steer(
                operationId: request.operationId, conversation: conversation, text: request.text,
                images: request.attachments ?? [], accepted: false))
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
}

extension ComposerModel {
    /// A steer's bubble, by its operation ID: back into the composer. If the model read it first, nothing comes back.
    func takeBack(steer operation: OperationID, in context: ComposerContext) {
        if let input = context.pending(operation) { takeBack(input, in: context) }
    }

    /// A steer's bubble, by its operation ID: withdrawn and dropped.
    func discard(steer operation: OperationID, in context: ComposerContext) {
        if let input = context.pending(operation) { discard(input, in: context) }
    }

    /// This conversation's steers and where each stands: the ones this phone sent, then the ones the session lists
    /// as waiting that it didn't (another device, or before a relaunch). The server's own steers (a question's
    /// answer, a secret request's outcome) have their own rows. One being taken back or discarded is hidden at once,
    /// as its strip was.
    func steers(in context: ComposerContext) -> [TranscriptSteer] {
        guard let outbox, let conversation = context.conversation else { return [] }
        // By the message each item sends: a steer-now's item is its cancel's, and its steer is the message after it.
        let items = Dictionary(
            outbox.pending(for: conversation.session).compactMap { item in item.message.map { ($0.operationId, item) } },
            uniquingKeysWith: { first, _ in first })
        let mine = steerLog.steers.filter { $0.conversation == conversation }
        let known = Set(mine.map(\.operationId))
        let listed = context.pending.filter { input in
            input.mode.known == .steer && !known.contains(input.operationId) && !input.isServerWritten
        }.map { input in
            SteerLog.Steer(
                operationId: input.operationId, conversation: conversation, text: input.text,
                images: input.attachments, accepted: true)
        }
        return (mine + listed).compactMap { steer in
            let input = context.pending(steer.operationId)
            if let input, isWithdrawn(input) { return nil }
            let state: TranscriptSteer.State =
                if let item = items[steer.operationId] {
                    switch sendingStatus(of: item) {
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
                operationId: steer.operationId, text: steer.text, images: steer.images, state: state)
        }
    }
}
