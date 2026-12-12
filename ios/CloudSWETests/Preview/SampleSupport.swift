import Foundation
import Synchronization
import Testing

@testable import CloudSWE

/// A clock a test moves by hand, for stores that date what they hold.
final class TestClock {
    var date = Sample.now
}

/// Keeps what a `.delay` asked to sleep, so no test waits on real time.
nonisolated final class SleepRecorder: Sendable {
    private let asked = Mutex<[Duration]>([])

    var durations: [Duration] { asked.withLock { $0 } }

    func sleep(_ duration: Duration) {
        asked.withLock { $0.append(duration) }
    }
}

extension SampleService {
    /// The calls that are not reads of the environments list, which every environment change follows with.
    var mutations: [SampleCall] { calls.filter { $0.route != .environments } }

    /// The held session of the chat with that title.
    func chat(_ title: String) throws -> Session {
        let row = try #require(state.summaries.first { $0.title == title })
        return try state.session(row.id)
    }

    func conversation(_ title: String) throws -> ConversationRef {
        let session = try chat(title)
        return ConversationRef(session: session.id, conversation: session.activeConversationId)
    }
}

extension RemoteList where Row == SessionSummary {
    var titles: [String] { rows.compactMap(\.title) }
}

/// The error a call throws, or nil when it succeeds.
func serviceError(_ body: () async throws -> Void) async -> ServiceError? {
    do {
        try await body()
        return nil
    } catch {
        return error as? ServiceError
    }
}

enum Board {
    static let chats = [
        "Retry Git proxy pushes on 429", "Fix the flaky keep-alive test", "Dark mode for the scoreboard",
        "Bump Pi and rerun codemode tests", "Try E2B desktop sandboxes", "Audit the sandbox_not_ready path",
    ]
    static let archived = [
        "Move sign-in to PKCE", "Trim the Docker test image", "Rename the scoreboard tabs", "Spike E2B snapshot restore",
    ]
}
