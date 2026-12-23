import SwiftUI

/// The model a new chat starts with, which Settings, New chat and the picker share. The effort is always set, so a
/// request sends the one on screen. Whether the server still offers the model is `ModelCatalogue.offered`'s to say.
@propertyWrapper
struct DefaultModelChoice: DynamicProperty {
    @AppStorage private var provider: String
    @AppStorage private var model: String
    @AppStorage private var effort: ThinkingEffort

    init(store: UserDefaults? = nil) {
        let standard = ModelChoice.standard
        _provider = AppStorage(wrappedValue: standard.provider.rawValue, "defaultProvider", store: store)
        _model = AppStorage(wrappedValue: standard.id, "defaultModel", store: store)
        _effort = AppStorage(wrappedValue: .default, "defaultEffort", store: store)
    }

    var wrappedValue: ModelChoice {
        get {
            guard let provider = ModelProvider(rawValue: provider) else { return .standard }
            return ModelChoice(provider: provider, id: model, effort: effort)
        }
        nonmutating set {
            provider = newValue.provider.rawValue
            model = newValue.id
            if let chosen = newValue.effort { effort = chosen }
        }
    }
}
