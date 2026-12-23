import Foundation

@testable import CloudSWE

/// Where one test keeps its files, deleted with whoever holds it: a suite that keeps one gets a new one for each test.
/// It doesn't exist yet, as on a first launch, so what the test writes has to make it.
nonisolated final class TemporaryFolder: Sendable {
    let url = URL.temporaryDirectory.appending(path: "cloud-swe-\(UUID().uuidString)", directoryHint: .isDirectory)

    deinit { try? FileManager.default.removeItem(at: url) }

    /// One launch's kept answers.
    var kept: KeptAnswers { KeptAnswers(directory: url) }
}
