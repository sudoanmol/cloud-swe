import Foundation

@testable import CloudSWE

extension ReadState {
    /// Nothing opened yet, in defaults of its own: every chat of the sample account is unread.
    static func sample() -> ReadState {
        let suite = "read-state-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        return ReadState(defaults: defaults, now: Sample.ago(days: 60))
    }
}
