import Foundation

/// The models the server offers, for the pickers and for the name of the model a chat runs on.
final class ModelCatalogue {
    /// One provider's models, in the server's order.
    struct Group: Identifiable {
        let provider: ModelProvider
        let models: [ListModelsResponse.Model]

        var id: ModelProvider { provider }
    }

    let answer: RemoteValue<ListModelsResponse>

    init(service: any CloudService, kept: KeptAnswers = .none) {
        answer = RemoteValue(kept: kept, as: .models) { try await service.models() }
    }

    /// What a picker shows. A provider this app has no key screen for is left out.
    var groups: [Group] {
        (answer.value?.providers ?? []).compactMap { listed in
            ModelProvider(rawValue: listed.provider).map { Group(provider: $0, models: listed.models) }
        }
    }

    /// The model's name, or its ID while the server hasn't answered or when it no longer lists the model.
    func name(ofModel id: String, from provider: String) -> String {
        model(id, from: provider)?.displayName ?? id
    }

    func name(of choice: ModelChoice) -> String {
        name(ofModel: choice.id, from: choice.provider.rawValue)
    }

    /// The efforts the chosen model takes, weakest first. None for a model the server doesn't list, as it doesn't say.
    func efforts(for choice: ModelChoice) -> [ThinkingEffort] {
        let model = model(choice.id, from: choice.provider.rawValue)
        return ThinkingEffort.allCases.filter { model?.efforts.contains($0.rawValue) == true }
    }

    /// The choice as the server takes it: an effort the model doesn't take becomes the strongest it does below that. A
    /// model that isn't listed stays as it is. A newer one took its place, and the server still runs it, or its provider
    /// has no key, which the app then asks for. Another model could cost many times as much, or have somebody else paid.
    func offered(_ choice: ModelChoice) -> ModelChoice {
        let taken = efforts(for: choice)
        guard !taken.isEmpty, let effort = choice.effort, !taken.contains(effort) else { return choice }
        var choice = choice
        choice.effort = ThinkingEffort.allCases.prefix { $0 != effort }.last(where: taken.contains) ?? taken.first
        return choice
    }

    private func model(_ id: String, from provider: String) -> ListModelsResponse.Model? {
        answer.value?.providers.first { $0.provider == provider }?.models.first { $0.id == id }
    }
}
