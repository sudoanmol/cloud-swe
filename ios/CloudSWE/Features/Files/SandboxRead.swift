import Foundation
import Observation

/// One read of the sandbox a screen shows: a folder, a search, a file, or what changed. It fetches only when asked, on
/// open and on pull to refresh, because a read wakes a sleeping sandbox and keeps it awake, which costs money. Never
/// poll it.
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

    /// What the screen shows in place of a value, or nil once there is one. `workspace` is the session's sandbox state
    /// as last reported.
    func state(workspace: Workspace.State? = nil) -> SandboxReadState? {
        if value != nil { return nil }
        if !isLoading, let failure { return .failed(failure) }
        return .loading(waking: SandboxReadState.wakes(workspace))
    }
}

nonisolated enum SandboxReadState: Equatable {
    case loading(waking: Bool)
    case failed(ServiceError)

    /// A read of a sandbox that isn't running wakes it, which takes a few seconds. A deleted one refuses at
    /// once, and one the app hasn't heard about gets only a spinner.
    static func wakes(_ state: Workspace.State?) -> Bool {
        guard let state else { return false }
        return state != .running && state != .deleted
    }
}

/// Why a read failed, sorted by what the screen offers.
nonisolated enum SandboxFailure {
    /// A read never brings the sandbox back, a message does, so there is nothing to try again.
    case deleted
    /// This one can't start now: too many are running, or the provider has no room or no starts left.
    case limit
    case unreachable
    /// What was asked for isn't there, so trying again changes nothing.
    case notFound
    /// No connection, an unreadable answer, a server fault.
    case other

    init(_ error: ServiceError) {
        switch error.code {
        case .sandboxDeleted: self = .deleted
        case .sandboxLimitReached, .sandboxNoMemory, .sandboxNoMachine, .sandboxNoStarts, .sandboxTooMany:
            self = .limit
        case .sandboxUnreachable: self = .unreachable
        case .pathNotFound, .repoNotFound, .refNotFound: self = .notFound
        default: self = .other
        }
    }
}
