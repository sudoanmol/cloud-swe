import Foundation
import Observation

/// The chat's "…" actions: rename, compact, archive and, while the agent works, stop. Each action calls the store
/// or the service once; the model keeps no operation ID of its own.
@Observable
final class ChatMenuModel {
    nonisolated struct Failure: Hashable, Sendable {
        let title: String
        let message: String
    }

    let session: Session
    /// True while the composer would send rather than stop, so stopping belongs in this menu (15b).
    let showsStop: Bool

    /// The rename alert's text, kept while the alert is up.
    var draft = ""

    private(set) var isCompacting = false
    private(set) var failure: Failure?

    private let store: SessionListStore
    private let service: any CloudService
    private let stop: () -> Void

    init(
        session: Session,
        store: SessionListStore,
        service: any CloudService,
        showsStop: Bool,
        stop: @escaping () -> Void
    ) {
        self.session = session
        self.store = store
        self.service = service
        self.showsStop = showsStop
        self.stop = stop
    }

    private var conversation: ConversationRef {
        ConversationRef(session: session.id, conversation: session.activeConversationId)
    }

    // MARK: Rename

    var canSaveRename: Bool { ChatText.renamed(draft) != nil }

    func beginRename() {
        draft = session.title ?? ""
    }

    /// Saves the trimmed title, cut to `SessionLimits.title`. A blank or unchanged title sends nothing.
    func saveRename() async {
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
    func compact() async {
        guard !isCompacting else { return }
        isCompacting = true
        defer { isCompacting = false }
        do {
            try await service.compact(CompactRequest(), in: conversation)
        } catch is CancellationError {
        } catch let error as ServiceError where error.code == .compactionRunning {
        } catch {
            failure = Failure(
                title: "Couldn't compact the context", message: ChatText.failure(ServiceError(thrown: error)))
        }
    }

    // MARK: Archive and stop

    /// Archives the chat. True when it is archived, so the caller can leave the chat.
    func archive() async -> Bool {
        do {
            try await store.archive(session.id)
            return true
        } catch is CancellationError {
            return false
        } catch {
            failure = Failure(
                title: "Couldn't archive the chat", message: ChatText.failure(ServiceError(thrown: error)))
            return false
        }
    }

    /// Hands the stop to the composer, which puts the waiting messages back in the box.
    func stopRun() {
        stop()
    }

    func dismissFailure() {
        failure = nil
    }
}
