import Foundation
import Observation

/// The chat's "…" actions: rename, compact, archive and unarchive. Each calls the store or the service once; the model keeps no
/// operation ID of its own. The chat's owner keeps one per chat, so an alert outlives the menu closing.
@Observable
final class ChatMenuModel {
    nonisolated struct Failure: Hashable, Sendable {
        let title: String
        let message: String
    }

    /// The chat as it was when Rename was tapped, while the rename alert is up.
    var renaming: Session?
    /// The rename alert's text.
    var draft = ""
    var failure: Failure?
    private(set) var isCompacting = false

    private let store: SessionListStore
    private let service: any CloudService

    init(store: SessionListStore, service: any CloudService) {
        self.store = store
        self.service = service
    }

    // MARK: Rename

    var canSaveRename: Bool { ChatText.renamed(draft) != nil }

    func beginRename(_ session: Session) {
        draft = session.title ?? ""
        renaming = session
    }

    /// Saves the trimmed title, cut to `SessionLimits.title`. A blank or unchanged title sends nothing.
    func saveRename(of session: Session) async {
        guard let title = ChatText.renamed(draft), title != session.title else { return }
        do {
            try await store.rename(session.id, to: title)
        } catch is CancellationError {
        } catch {
            failure = Failure(
                title: "Couldn't rename the chat", message: ChatText.failure(ServiceError(thrown: error)))
        }
    }

    // MARK: Compact

    /// Asks Pi to compact the context now. `compaction_running` means it is already going, so nothing went wrong.
    func compact(_ session: Session) async {
        guard !isCompacting else { return }
        isCompacting = true
        defer { isCompacting = false }
        do {
            try await service.compact(
                CompactRequest(),
                in: ConversationRef(session: session.id, conversation: session.activeConversationId))
        } catch is CancellationError {
        } catch let error as ServiceError where error.code == .compactionRunning {
        } catch {
            failure = Failure(
                title: "Couldn't compact the context", message: ChatText.failure(ServiceError(thrown: error)))
        }
    }

    // MARK: Archive

    /// Archives the chat. The person has already left it, so a refusal is returned for the screen they are on now
    /// rather than kept here; the chat is back in Chats by then.
    func archive(_ session: Session) async -> Refusal? {
        do {
            try await store.archive(session.id)
            return nil
        } catch is CancellationError {
            return nil
        } catch {
            return Refusal(title: "Couldn't archive the chat", message: ChatText.failure(ServiceError(thrown: error)))
        }
    }

    /// Puts an archived chat back in Chats. The chat stays open; the server's session update clears its "Archived".
    func unarchive(_ session: Session) async {
        do {
            try await store.unarchive(session.id)
        } catch is CancellationError {
        } catch {
            failure = Failure(
                title: "Couldn't unarchive the chat", message: ChatText.failure(ServiceError(thrown: error)))
        }
    }
}
