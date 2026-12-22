import Foundation
import Observation

/// The models the server offers, for the pickers and for the name of the model a chat runs on. The last answer is kept
/// on the phone and shows until the server answers a different one.
@Observable
final class ModelCatalogue {
    /// One provider's models, in the server's order.
    struct Group: Identifiable {
        let provider: ModelProvider
        let models: [ListModelsResponse.Model]

        var id: ModelProvider { provider }
    }

    private(set) var answer: Loadable<ListModelsResponse> = .loading
    /// Why the newest refresh failed, whether or not an answer is showing.
    private(set) var error: ServiceError?

    private let service: any CloudService
    private let kept: KeptAnswers

    init(service: any CloudService, kept: KeptAnswers = .none) {
        self.service = service
        self.kept = kept
        if let answer: ListModelsResponse = kept.read(.models) { self.answer = .loaded(answer) }
    }

    func refresh() async {
        let before = answer
        if case .failed = before { answer = .loading }
        do {
            let new = try await service.models()
            if answer != .loaded(new) {
                answer = .loaded(new)
                kept.write(new, as: .models)
            }
            if error != nil { error = nil }
        } catch is CancellationError {
            // The screen that asked is gone: show the failure again, so the spinner doesn't stay for good.
            if case .loading = answer { answer = before }
        } catch {
            let error = ServiceError(thrown: error)
            if answer.value == nil { answer = .failed(error) }
            self.error = error
        }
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

    /// The efforts the chosen model takes, weakest first. None for a model the server doesn't list: it refuses any
    /// change to one.
    func efforts(for choice: ModelChoice) -> [ThinkingEffort] {
        let model = model(choice.id, from: choice.provider.rawValue)
        return ThinkingEffort.allCases.filter { model?.efforts.contains($0.rawValue) == true }
    }

    /// The choice as the server takes it: a model it no longer lists becomes the first of the same provider, and an
    /// effort the model doesn't take becomes the strongest it does below that. Unchanged until the server has answered.
    func offered(_ choice: ModelChoice) -> ModelChoice {
        guard answer.value != nil else { return choice }
        var choice = choice
        if model(choice.id, from: choice.provider.rawValue) == nil {
            guard let first = groups.first(where: { $0.provider == choice.provider })?.models.first else {
                return .standard
            }
            choice.id = first.id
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
