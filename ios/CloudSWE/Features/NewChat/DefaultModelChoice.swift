import SwiftUI

nonisolated extension ModelChoice {
    /// The stored default model and effort (`SettingsDefaults`). A value this build doesn't know falls back to the
    /// design's default, and the effort is always set, so a request sends the one on screen.
    init(storedModel: String, storedEffort: String) {
        self.init(
            id: ModelID(rawValue: storedModel) ?? .opus, effort: ThinkingEffort(rawValue: storedEffort) ?? .default)
    }

    init(defaults: UserDefaults) {
        self.init(
            storedModel: defaults.string(forKey: SettingsDefaults.modelKey) ?? SettingsDefaults.model,
            storedEffort: defaults.string(forKey: SettingsDefaults.effortKey) ?? SettingsDefaults.effort)
    }
}

/// The model a new chat starts with, read and written under the two keys Settings shows. `$choice` is the binding the
/// model picker takes.
@propertyWrapper
struct DefaultModelChoice: DynamicProperty {
    @AppStorage(SettingsDefaults.modelKey) private var model = SettingsDefaults.model
    @AppStorage(SettingsDefaults.effortKey) private var effort = SettingsDefaults.effort

    var wrappedValue: ModelChoice {
        get { ModelChoice(storedModel: model, storedEffort: effort) }
        nonmutating set {
            model = newValue.id.rawValue
            if let chosen = newValue.effort { effort = chosen.rawValue }
        }
    }

    var projectedValue: Binding<ModelChoice> {
        Binding(get: { wrappedValue }, set: { wrappedValue = $0 })
    }
}
