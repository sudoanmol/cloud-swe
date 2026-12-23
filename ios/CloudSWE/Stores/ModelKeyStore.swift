import Foundation
import Observation

/// Whether the server has a key for each model provider, for the API key screens, Settings, the pickers and the new
/// chat. A key passes through to the server and is never kept; no call returns one.
final class ModelKeyStore {
    private let service: any CloudService
    private let statuses: [ModelProvider: RemoteValue<ModelCredentialStatus>]

    init(service: any CloudService, kept: KeptAnswers = .none) {
        self.service = service
        let statuses = ModelProvider.allCases.map { provider in
            (provider, RemoteValue(kept: kept, as: .modelKey(provider)) { try await service.modelCredential(provider) })
        }
        self.statuses = Dictionary(uniqueKeysWithValues: statuses)
    }

    subscript(provider: ModelProvider) -> RemoteValue<ModelCredentialStatus> { statuses[provider]! }

    /// The first provider's failure, for what shows one notice for them all.
    var error: ServiceError? {
        ModelProvider.allCases.lazy.compactMap { self[$0].error }.first
    }

    /// The server has no key for the provider, so its models can't run. False until the status is known.
    func needsKey(_ provider: ModelProvider) -> Bool {
        self[provider].value?.configured == false
    }

    func refresh() async {
        await withTaskGroup { group in
            for status in statuses.values {
                group.addTask { await status.refresh() }
            }
        }
    }

    func set(_ key: String, for provider: ModelProvider) async throws {
        self[provider].change(to: try await service.setModelCredential(provider, to: key))
    }

    /// Removes the saved key. The server then uses none, not even its own.
    func delete(_ provider: ModelProvider) async throws {
        self[provider].change(to: try await service.deleteModelCredential(provider))
    }
}
