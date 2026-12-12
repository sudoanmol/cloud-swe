import Foundation
import Observation

/// The one read the session panel does for itself: the changes summary on its Changes row. It runs once, when the
/// panel opens, and only while the sandbox is running: a read wakes a sleeping sandbox and costs money.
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
    @ObservationIgnored private var didLoad = false

    init(session: Session, service: any CloudService) {
        self.session = session.id
        self.service = service
        changes =
            session.repos.isEmpty ? .noRepository : session.workspace.state.known == .running ? .loading : .asleep
    }

    func load() async {
        guard !didLoad else { return }
        didLoad = true
        guard changes == .loading else { return }
        do {
            let answer = try await service.changes(in: session, ChangesQuery(patches: false))
            changes = .loaded(answer.totals)
        } catch is CancellationError {
            // The panel went away before the answer. The next opening asks again.
        } catch {
            changes = .unavailable
        }
    }
}
