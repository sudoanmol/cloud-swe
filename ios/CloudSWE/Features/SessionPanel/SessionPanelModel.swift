import Foundation
import Observation

/// The two reads the session panel does for itself, once, when it opens. The changes summary on its Changes row is
/// read only while the sandbox is running: a read wakes a sleeping sandbox and costs money. The totals last read for
/// the chat show at once meanwhile, and stay if the read fails. The Device row's read wakes nothing.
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
    /// Whether the chat's cloud device is up. It starts as the panel last saw it and is read on every opening: the
    /// read asks the device's provider and never wakes the sandbox. A failed read leaves it as it was.
    private(set) var deviceIsLive: Bool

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
        deviceIsLive = kept.liveDevices.contains(session.id)
    }

    func load() async {
        guard !didLoad else { return }
        didLoad = true
        async let device: Void = loadDevice()
        await loadChanges()
        await device
    }

    private func loadDevice() async {
        guard let device = try? await service.device(of: session) else { return }
        deviceIsLive = device.isLive
        if device.isLive { kept.liveDevices.insert(session) } else { kept.liveDevices.remove(session) }
    }

    private func loadChanges() async {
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

/// What the panel last read for each chat, held for as long as the app runs, so the panel opens with it.
final class KeptChangeTotals {
    static let shared = KeptChangeTotals()

    var totals: [SessionID: Changes.Totals] = [:]
    /// The chats whose device was live at the last look.
    var liveDevices: Set<SessionID> = []
}
