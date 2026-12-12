import Foundation
import Observation

/// What a chat row can do to its chat: rename, archive and unarchive, with the failure to show when one is refused.
@Observable
final class ChatActions {
    nonisolated struct Failure: Hashable, Sendable {
        let title: String
        let message: String
    }

    /// The chat the rename alert is about, while it is up.
    var renaming: SessionSummary?
    /// The rename alert's text.
    var draft = ""
    var failure: Failure?

    private let store: SessionListStore

    init(store: SessionListStore) {
        self.store = store
    }

    var canSaveRename: Bool { ChatText.renamed(draft) != nil }

    func startRename(_ chat: SessionSummary) {
        draft = chat.title ?? ""
        renaming = chat
    }

    /// Saves the draft. A draft that changes nothing sends nothing.
    func saveRename(of chat: SessionSummary) async {
        guard let title = ChatText.renamed(draft), title != chat.title else { return }
        await perform("Couldn't rename the chat") { try await $0.rename(chat.id, to: title) }
    }

    func archive(_ id: SessionID) async {
        await perform("Couldn't archive the chat") { try await $0.archive(id) }
    }

    func unarchive(_ id: SessionID) async {
        await perform("Couldn't unarchive the chat") { try await $0.unarchive(id) }
    }

    private func perform(_ title: String, _ change: (SessionListStore) async throws -> Void) async {
        do {
            try await change(store)
        } catch is CancellationError {
        } catch {
            failure = Failure(title: title, message: ChatText.failure(ServiceError(thrown: error)))
        }
    }
}
