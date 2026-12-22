import SwiftUI

nonisolated extension ModelChoice {
    /// The stored default model and effort (`SettingsDefaults`). A provider this build doesn't know falls back to the
    /// standard choice, and the effort is always set, so a request sends the one on screen. Whether the server still
    /// offers the model is `ModelCatalogue.offered`'s to say.
    init(storedProvider: String, storedModel: String, storedEffort: String) {
        let effort = ThinkingEffort(rawValue: storedEffort) ?? .default
        if let provider = ModelProvider(rawValue: storedProvider) {
            self.init(provider: provider, id: storedModel, effort: effort)
        } else {
            self.init(provider: ModelChoice.standard.provider, id: ModelChoice.standard.id, effort: effort)
        }
    }

    init(defaults: UserDefaults) {
        self.init(
            storedProvider: defaults.string(forKey: SettingsDefaults.providerKey) ?? SettingsDefaults.provider,
            storedModel: defaults.string(forKey: SettingsDefaults.modelKey) ?? SettingsDefaults.model,
            storedEffort: defaults.string(forKey: SettingsDefaults.effortKey) ?? SettingsDefaults.effort)
    }
}

/// The model a new chat starts with, read and written under the three keys Settings shows.
@propertyWrapper
struct DefaultModelChoice: DynamicProperty {
    @AppStorage(SettingsDefaults.providerKey) private var provider = SettingsDefaults.provider
    @AppStorage(SettingsDefaults.modelKey) private var model = SettingsDefaults.model
    @AppStorage(SettingsDefaults.effortKey) private var effort = SettingsDefaults.effort

    var wrappedValue: ModelChoice {
        get { ModelChoice(storedProvider: provider, storedModel: model, storedEffort: effort) }
        nonmutating set {
            provider = newValue.provider.rawValue
            model = newValue.id
            if let chosen = newValue.effort { effort = chosen.rawValue }
        }
    }
}
