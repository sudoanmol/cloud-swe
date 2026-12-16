import Foundation
import Observation

/// The one read the session panel does for itself: the changes summary on its Changes row. It runs once, when the
/// panel opens, and only while the sandbox is running: a read wakes a sleeping sandbox and costs money. The totals
/// last read for the chat show at once meanwhile, and stay if the read fails.
@Observable
final class SessionPanelModel {
    enum ChangesSummary: Equatable {
        case loading
        case loaded(Changes.Totals)
        /// The sandbox isn't running, so no read was made; the row says `Sandbox asleep`.
        case asleep
        /// The chat has no repository, so there is nothing to read.
        case noRepository
        /// The one read failed; the row says `Not loaded` and still opens Changes, which shows the reason.
        case unavailable
    }

    private(set) var changes: ChangesSummary

    private let session: SessionID
    private let service: any CloudService
    private let kept: KeptChangeTotals
    private let reads: Bool
    @ObservationIgnored private var didLoad = false

    init(session: Session, service: any CloudService, kept: KeptChangeTotals = .shared) {
        self.session = session.id
        self.service = service
        self.kept = kept
        reads = !session.repos.isEmpty && session.workspace.state.known == .running
        changes =
            session.repos.isEmpty ? .noRepository
            : !reads ? .asleep
            : kept.totals[session.id].map(ChangesSummary.loaded) ?? .loading
    }

    func load() async {
        guard !didLoad else { return }
        didLoad = true
        guard reads else { return }
        do {
            let answer = try await service.changes(in: session, ChangesQuery(patches: false))
            kept.totals[session] = answer.totals
            changes = .loaded(answer.totals)
        } catch is CancellationError {
            // The panel went away before the answer. The next opening asks again.
        } catch {
            if changes == .loading { changes = .unavailable }
        }
    }
}

/// The change totals last read for each chat, held for as long as the app runs, so the panel opens with them.
final class KeptChangeTotals {
    static let shared = KeptChangeTotals()

    var totals: [SessionID: Changes.Totals] = [:]
}
