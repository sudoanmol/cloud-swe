import Foundation
import Observation

/// One read of the sandbox a screen shows: a folder, a search or a file. It fetches only when asked, on open and on pull
/// to refresh, because a read wakes a sleeping sandbox and keeps it awake, which costs money. Never poll it.
///
/// A failed read keeps what was loaded before; the error goes in `failure` until a read succeeds.
@Observable
final class SandboxRead<Value: Sendable> {
    private(set) var value: Value?
    private(set) var failure: ServiceError?
    private(set) var isLoading = false

    private let fetch: @MainActor () async throws -> Value

    init(fetch: @escaping @MainActor () async throws -> Value) {
        self.fetch = fetch
    }

    /// Reads again, unless a read is already on its way. A cancelled read changes nothing.
    func load() async {
        guard !isLoading else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            value = try await fetch()
            failure = nil
        } catch is CancellationError {
        } catch {
            failure = ServiceError(thrown: error)
        }
    }

    /// What the screen shows. `workspace` is the session's sandbox state as last reported; a first read of a sandbox
    /// that isn't running is waking it.
    func phase(workspace: Workspace.State?) -> SandboxPhase<Value> {
        if let value { return .loaded(value) }
        if !isLoading, let failure { return .failed(SandboxFailure(failure)) }
        return .loading(waking: workspace != nil && workspace != .running)
    }
}

nonisolated enum SandboxPhase<Value> {
    /// Nothing to show yet. `waking` when the read is waking the sandbox (19c).
    case loading(waking: Bool)
    case loaded(Value)
    case failed(SandboxFailure)
}

/// Why a read failed, sorted by what the screen offers. Each message is the server's as it is, or the app's own for a
/// failure that carries none.
nonisolated enum SandboxFailure: Equatable {
    /// `sandbox_deleted`: a read never brings it back, a message does, so there is nothing to try again.
    case deleted(message: String)
    /// `sandbox_limit_reached`: too many sandboxes are running to wake this one.
    case limit(message: String)
    /// Anything else, `sandbox_unreachable` and `path_not_found` included.
    case other(message: String)

    init(_ error: ServiceError) {
        let message = error.filesMessage
        switch error.code {
        case .sandboxDeleted: self = .deleted(message: message)
        case .sandboxLimitReached: self = .limit(message: message)
        default: self = .other(message: message)
        }
    }
}

nonisolated extension ServiceError {
    /// The server's messages are written for people and safe to show as they are; these are the app's own for the
    /// three failures that carry no server message.
    var filesMessage: String {
        switch self {
        case .api(_, let message, _): message
        case .signedOut: "You're signed out. Sign in again."
        case .noAnswer: "No connection. Check your network and try again."
        case .badAnswer: "The server sent an answer the app couldn't read. Try again."
        }
    }
}
