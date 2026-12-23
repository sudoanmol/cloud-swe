import Foundation
import Testing

/// Waits up to twenty seconds for `condition`, since a screen takes its own time to come and go. If it never holds,
/// says so and stops the test.
func waitUntil(
    _ condition: () -> Bool, otherwise message: @autoclosure () -> String = "The condition never held",
    sourceLocation: SourceLocation = #_sourceLocation
) async throws {
    for _ in 0..<2_000 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("\(message())", sourceLocation: sourceLocation)
    throw CancellationError()
}
