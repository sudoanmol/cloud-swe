import Foundation
import Observation

/// The Device sheet's state: one read of the chat's device when the sheet opens, and another whenever the stream
/// ends, since a stream's address dies with its device. It never polls: the read asks the device's provider.
@Observable
final class DeviceModel {
    enum Phase: Equatable {
        case loading
        /// No device is up: none was started, it is still starting, or it ended.
        case off
        case live(Device.Live)
        /// The read failed, or a live device's screen couldn't be played. Try again asks afresh.
        case unavailable
    }

    private(set) var phase: Phase = .loading
    /// Counts the players started. A new number makes the sheet start a new player, with a new connection.
    private(set) var player = 0

    private let session: SessionID
    private let service: any CloudService
    /// A stream that ends before it showed a frame gets one more try, so a device that is live but can't be played
    /// ends on `unavailable` instead of reconnecting for ever.
    @ObservationIgnored private var mayRetry = true
    @ObservationIgnored private var didLoad = false

    init(session: SessionID, service: any CloudService) {
        self.session = session
        self.service = service
    }

    func load() async {
        guard !didLoad else { return }
        didLoad = true
        await read()
    }

    /// The person asked again after a failure.
    func retry() async {
        mayRetry = true
        phase = .loading
        await read()
    }

    /// The player showed its first frame, so the next loss of the stream is a new one.
    func streamPlayed() {
        mayRetry = true
    }

    /// The player lost the stream or never got it. The device may have stopped, so the server is asked again.
    func streamEnded() async {
        guard case .live = phase else { return }
        guard mayRetry else {
            phase = .unavailable
            return
        }
        mayRetry = false
        await read()
    }

    private func read() async {
        do {
            switch try await service.device(of: session) {
            case .off:
                phase = .off
            case .live(let live):
                phase = .live(live)
                player += 1
            case .unknown:
                // A state a newer server added: nothing this app can play.
                phase = .unavailable
            }
        } catch is CancellationError {
            // The sheet went away before the answer.
        } catch {
            phase = .unavailable
        }
    }
}
