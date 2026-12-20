import Foundation
import Observation

/// Whether the server has a model key, for the API key screen, Settings and the new chat. A key passes through to the
/// server and is never kept; no call returns one. The last status is kept on the phone and shows until the server
/// answers a different one.
@Observable
final class ModelKeyStore {
    private var state: Refreshable<ModelCredentialStatus> = .loading
    var status: Loadable<ModelCredentialStatus> { state.loadable }
    /// Why the newest refresh failed while a status was showing.
    var failure: ServiceError? { state.refreshFailure }

    private let service: any CloudService
    private let kept: KeptAnswers
    /// Counts saves and deletes, so a refresh that started before one doesn't put the older status back.
    @ObservationIgnored private var changes = 0

    init(service: any CloudService, kept: KeptAnswers = .none) {
        self.service = service
        self.kept = kept
        if let status: ModelCredentialStatus = kept.read(.modelKey) { self.state = .loaded(status) }
    }

    /// Why the newest refresh failed, whether or not a status is showing.
    var error: ServiceError? { state.error }

    /// The server has no key to use, so a new chat can't start False until the status is known.
    var needsKey: Bool { state.value?.configured == false }

    func refresh() async {
        if case .failed = state { state = .loading }
        let seen = changes
        do {
            let answer = try await service.modelCredential(.anthropic)
            guard seen == changes else { return }
            hold(answer)
        } catch is CancellationError {
        } catch {
            guard seen == changes else { return }
            let error = ServiceError(thrown: error)
            if let existing = state.value {
                state = .loaded(existing, refreshFailure: error)
            } else {
                state = .failed(error)
            }
        }
    }

    func set(_ key: String) async throws {
        let answer = try await service.setModelCredential(.anthropic, SetModelCredentialRequest(key: key))
        changes += 1
        hold(answer)
    }

    /// Removes the saved key. The server then uses none, not even its own.
    func delete() async throws {
        let answer = try await service.deleteModelCredential(.anthropic)
        changes += 1
        hold(answer)
    }

    /// Shows and keeps the answer when it differs from the one showing.
    private func hold(_ answer: ModelCredentialStatus) {
        let next: Refreshable<ModelCredentialStatus> = .loaded(answer)
        if state != next {
            if state.value != answer { kept.write(answer, as: .modelKey) }
            state = next
        }
    }
}
