import Network
import Observation

/// Whether the phone has a network path, so a list that failed for want of one loads again by itself the moment one
/// is back (04g). It only reports; each screen's own failed fetch is what shows "No connection".
@Observable
final class ConnectionMonitor {
    private(set) var isOnline = true

    @ObservationIgnored private var monitor: NWPathMonitor?

    /// Starts watching. Calling it again changes nothing.
    func start() {
        guard monitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { @MainActor in self?.isOnline = online }
        }
        monitor.start(queue: DispatchQueue(label: "com.anmolhurkat.CloudSWE.connection"))
        self.monitor = monitor
    }

    isolated deinit {
        monitor?.cancel()
    }
}
