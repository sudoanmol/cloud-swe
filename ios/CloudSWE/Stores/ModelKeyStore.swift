import Foundation
import Observation

/// Whether the server has a key for each model provider, for the API key screens, Settings, the pickers and the new
/// chat. A key passes through to the server and is never kept; no call returns one. The last statuses are kept on the
/// phone and show until the server answers different ones.
@Observable
final class ModelKeyStore {
    private var statuses: [ModelProvider: Loadable<ModelCredentialStatus>] = [:]
    /// Why the newest refresh failed while a status was showing.
    private var failures: [ModelProvider: ServiceError] = [:]

    private let service: any CloudService
    private let kept: KeptAnswers
    /// Counts saves and deletes, so a refresh that started before one doesn't put the older status back.
    @ObservationIgnored private var changes: [ModelProvider: Int] = [:]

    init(service: any CloudService, kept: KeptAnswers = .none) {
        self.service = service
        self.kept = kept
        for status in kept.read(.modelKeys, as: [ModelCredentialStatus].self) ?? [] {
            if let provider = ModelProvider(rawValue: status.provider) { statuses[provider] = .loaded(status) }
        }
    }

    func status(_ provider: ModelProvider) -> Loadable<ModelCredentialStatus> {
        statuses[provider] ?? .loading
    }

    /// Why a provider's newest refresh failed, whether or not a status is showing.
    func error(_ provider: ModelProvider) -> ServiceError? {
        if case .failed(let error) = status(provider) { error } else { failures[provider] }
    }

    /// The first provider's failure, for what shows one notice for them all.
    var error: ServiceError? {
        ModelProvider.allCases.lazy.compactMap { self.error($0) }.first
    }

    /// The server has no key for the provider, so its models can't run. False until the status is known.
    func needsKey(_ provider: ModelProvider) -> Bool {
        status(provider).value?.configured == false
    }

    func refresh() async {
        await withTaskGroup { group in
            for provider in ModelProvider.allCases {
                group.addTask { await self.refresh(provider) }
            }
        }
    }

    func refresh(_ provider: ModelProvider) async {
        let before = status(provider)
        if case .failed = before { statuses[provider] = .loading }
        let seen = changes[provider]
        do {
            let answer = try await service.modelCredential(provider)
            guard seen == changes[provider] else { return }
            hold(answer, for: provider)
        } catch is CancellationError {
            // The screen that asked is gone: show the failure again, so `error` still says there is something to retry.
            if status(provider) == .loading, before != .loading { statuses[provider] = before }
        } catch {
            guard seen == changes[provider] else { return }
            if status(provider).value == nil {
                statuses[provider] = .failed(ServiceError(thrown: error))
            } else {
                failures[provider] = ServiceError(thrown: error)
            }
        }
    }

    func set(_ key: String, for provider: ModelProvider) async throws {
        let answer = try await service.setModelCredential(provider, SetModelCredentialRequest(key: key))
        changes[provider, default: 0] += 1
        hold(answer, for: provider)
    }

    /// Removes the saved key. The server then uses none, not even its own.
    func delete(_ provider: ModelProvider) async throws {
        let answer = try await service.deleteModelCredential(provider)
        changes[provider, default: 0] += 1
        hold(answer, for: provider)
    }

    /// Shows and keeps the answer when it differs from the one showing.
    private func hold(_ answer: ModelCredentialStatus, for provider: ModelProvider) {
        if status(provider) != .loaded(answer) {
            statuses[provider] = .loaded(answer)
            kept.write(ModelProvider.allCases.compactMap { status($0).value }, as: .modelKeys)
        }
        if failures[provider] != nil { failures[provider] = nil }
    }
}
