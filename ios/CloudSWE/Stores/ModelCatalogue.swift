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

    /// The choice as the server takes it: a model it no longer lists becomes the standard one or else the first of the
    /// same provider, and an effort the model doesn't take becomes the strongest it does below that. Unchanged until the
    /// server has answered, and while the provider lists nothing because it has no key: the app then asks for the key,
    /// and never has somebody else pay instead.
    func offered(_ choice: ModelChoice) -> ModelChoice {
        guard answer.value != nil else { return choice }
        var choice = choice
        if model(choice.id, from: choice.provider.rawValue) == nil {
            guard let models = groups.first(where: { $0.provider == choice.provider })?.models else { return .standard }
            guard let first = models.first else { return choice }
            choice.id = models.first { $0.id == ModelChoice.standard.id }?.id ?? first.id
        }
        let taken = efforts(for: choice)
        guard let effort = choice.effort, !taken.contains(effort) else { return choice }
        choice.effort = ThinkingEffort.allCases.prefix { $0 != effort }.last(where: taken.contains) ?? taken.first
        return choice
    }

    private func model(_ id: String, from provider: String) -> ListModelsResponse.Model? {
        answer.value?.providers.first { $0.provider == provider }?.models.first { $0.id == id }
    }
}
