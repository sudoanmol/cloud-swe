import Foundation
import Observation

/// Sends a message the normal way, to the conversation given. The composer owns sending; the chat screen calls it
/// after an edit's rewind and for Try again.
typealias ChatSend = @MainActor (String, ConversationRef) async throws -> Void

/// Editing an earlier message (13c, 13d): the message being edited and its new text. An edit is a rewind before that
/// message, then a normal message with the new text. It is offered only while the chat is idle.
///
/// The chat screen hands this to its composer: while `isEditing`, the composer shows and changes `draft`, and its Send
/// calls `requestSend()`, which asks the person to confirm before anything is removed.
@Observable
final class MessageEditor {
    /// The user message being edited.
    private(set) var target: EntryID?
    var draft = ""
    /// The "Remove what came after?" alert is up.
    var isConfirming = false
    private(set) var isSending = false
    /// Why the last edit failed, to show once.
    var failure: String?

    var isEditing: Bool { target != nil }

    func begin(_ entry: EntryID, text: String) {
        target = entry
        draft = text
        isConfirming = false
    }

    func cancel() {
        target = nil
        draft = ""
        isConfirming = false
    }

    /// The composer's Send while editing.
    func requestSend() {
        guard isEditing, !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        isConfirming = true
    }

    /// "Remove and send": rewinds before the edited message, tells the store where the cut was, then sends the new
    /// text to the conversation the rewind moved to.
    func commit(store: ConversationStore, outbox: Outbox, send: ChatSend) async {
        guard let target, !isSending else { return }
        let text = draft
        isConfirming = false
        isSending = true
        defer { isSending = false }
        do {
            let receipt = try await outbox.rewind(
                RewindRequest(operationId: .random(), before: target), in: store.conversation)
            store.rewound(receipt, before: target)
            cancel()
            try await send(text, ConversationRef(session: receipt.sessionId, conversation: receipt.conversationId))
        } catch is CancellationError {
            return
        } catch {
            failure = ChatErrorText.message(for: error)
        }
    }
}

/// A plain sentence for a failed call. The server's own messages are safe to show as they are.
nonisolated enum ChatErrorText {
    static func message(for error: any Error) -> String {
        switch error as? ServiceError {
        case .api(_, let message, _): message
        case .signedOut: "You're signed out. Sign in again, then try again."
        case .noAnswer: "Couldn't reach the server. Check your connection, then try again."
        case .badAnswer, nil: "Something went wrong. Try again in a moment."
        }
    }
}
