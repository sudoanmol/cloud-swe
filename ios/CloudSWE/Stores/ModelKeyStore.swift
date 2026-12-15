import Foundation
import Observation

/// Whether the server has a model key, for the API key screen, Settings and the new chat. A key passes through to the
/// server and is never kept; no call returns one. The last status is kept on the phone and shows until the server
/// answers a different one.
@Observable
final class ModelKeyStore {
    private(set) var status: Loadable<ModelCredentialStatus> = .loading
    /// Why the newest refresh failed while a status was showing.
    private(set) var failure: ServiceError?

    private let service: any CloudService
    private let kept: KeptAnswers
    /// Counts saves and deletes, so a refresh that started before one doesn't put the older status back.
    @ObservationIgnored private var changes = 0

    init(service: any CloudService, kept: KeptAnswers = .none) {
        self.service = service
        self.kept = kept
        if let status: ModelCredentialStatus = kept.read(.modelKey) { self.status = .loaded(status) }
    }

    /// Why the newest refresh failed, whether or not a status is showing.
    var error: ServiceError? {
        if case .failed(let error) = status { error } else { failure }
    }

    /// The server has no key to use, so a new chat can't start False until the status is known.
    var needsKey: Bool { status.value?.configured == false }

    func refresh() async {
        if case .failed = status { status = .loading }
        let seen = changes
        do {
            let answer = try await service.modelCredential(.anthropic)
            guard seen == changes else { return }
            hold(answer)
        } catch is CancellationError {
        } catch {
            guard seen == changes else { return }
            if status.value == nil {
                status = .failed(ServiceError(thrown: error))
            } else {
                failure = ServiceError(thrown: error)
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
        if status != .loaded(answer) {
            status = .loaded(answer)
            kept.write(answer, as: .modelKey)
        }
        if failure != nil { failure = nil }
    }
}
