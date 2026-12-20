import SwiftUI

private enum SheetSubmission: Equatable {
    case idle
    case confirmingDelete
    case saving
    case deleting
    case failed(String)

    var isBusy: Bool { self == .saving || self == .deleting }

    var serverError: String? {
        if case .failed(let message) = self { message } else { nil }
    }
}

// MARK: - Add or edit a variable

/// Adds a variable, or edits one's value. A variable's name is its route, so editing keeps it and changing it means
/// deleting and adding another. The value is visible here because the agent and the app both see it.
struct VariableEditorSheet: View {
    let environment: String
    let key: String?
    let store: EnvironmentStore

    @Environment(\.dismiss) private var dismiss

    @State private var name: String
    @State private var value: String
    @State private var showsProblems = false
    @State private var submission: SheetSubmission = .idle

    init(environment: String, key: String?, store: EnvironmentStore) {
        self.environment = environment
        self.key = key
        self.store = store
        _name = State(initialValue: key ?? "")
        _value = State(
            initialValue: key.flatMap { store.environment(named: environment)?.variables[$0]?.value } ?? ""
        )
    }

    var body: some View {
        SettingsSheetLayout(
            title: key == nil ? "Add variable" : "Edit variable",
            saveTitle: "Save",
            isSaving: submission.isBusy,
            onSave: save,
            destructiveTitle: key == nil ? nil : "Delete variable",
            onDestructive: key == nil ? nil : { if !submission.isBusy { submission = .confirmingDelete } }
        ) {
            SettingsSheetCard {
                if key == nil {
                    SettingsTextField(
                        title: "Name",
                        prompt: "API_KEY",
                        text: $name,
                        capitalization: .characters,
                        accessibilityLabel: "Variable name"
                    )
                } else {
                    SettingsReadOnlyField(title: "Name", value: name)
                }

                SettingsTextField(
                    title: "Value",
                    prompt: "Value",
                    text: $value,
                    accessibilityLabel: "Variable value"
                )
            }

            if let problem = shownProblem {
                SettingsProblemText(problem)
            }

            if let serverError = submission.serverError {
                DSBannerCard(serverError, style: .error(systemImage: "exclamationmark.triangle"))
            }
        }
        .confirmationDialog(
            "Delete \(name)?",
            isPresented: Binding(
                get: { submission == .confirmingDelete },
                set: { if !$0 && submission == .confirmingDelete { submission = .idle } }
            ),
            titleVisibility: .visible
        ) {
            Button("Delete variable", role: .destructive) { delete() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The agent won't see it anymore.")
        }
    }

    private var validationProblem: String? {
        (key == nil ? EnvironmentRules.variableNameProblem(name) : nil)
            ?? EnvironmentRules.variableValueProblem(value)
    }

    private var shownProblem: String? {
        if showsProblems { return validationProblem }
        if key == nil, !name.isEmpty, let problem = EnvironmentRules.variableNameProblem(name) { return problem }
        if !value.isEmpty, let problem = EnvironmentRules.variableValueProblem(value) { return problem }
        return nil
    }

    private func save() {
        guard !submission.isBusy else { return }
        showsProblems = true
        guard validationProblem == nil else {
            submission = .idle
            return
        }

        submission = .saving

        Task {
            do {
                try await store.setVariable(name, to: value, in: environment)
                dismiss()
            } catch {
                submission = .failed(ServiceError(thrown: error).settingsMessage)
            }
        }
    }

    private func delete() {
        guard !submission.isBusy, let key else { return }
        submission = .deleting

        Task {
            do {
                try await store.deleteVariable(key, in: environment)
                dismiss()
            } catch {
                submission = .failed(ServiceError(thrown: error).settingsMessage)
            }
        }
    }
}

// MARK: - Add or replace a network secret

/// Adds a network secret or replaces its value. The value lives only in this sheet's state: it is sent, never shown
/// again, and never kept by a store.
struct NetworkSecretEditorSheet: View {
    let environment: String
    let key: String?
    let store: EnvironmentStore

    @Environment(\.dismiss) private var dismiss

    @State private var name: String
    @State private var hostsText: String
    @State private var value = ""
    @State private var showsProblems = false
    @State private var submission: SheetSubmission = .idle

    init(environment: String, key: String?, store: EnvironmentStore) {
        self.environment = environment
        self.key = key
        self.store = store
        let held = key.flatMap { store.environment(named: environment)?.networkSecrets[$0] }
        _name = State(initialValue: key ?? "")
        _hostsText = State(initialValue: held.map { EnvironmentRules.hostsText($0.hosts) } ?? "")
    }

    var body: some View {
        SettingsSheetLayout(
            title: key == nil ? "Add secret" : "Replace secret",
            saveTitle: key == nil ? "Add secret" : "Replace",
            isSaving: submission.isBusy,
            onSave: save,
            destructiveTitle: key == nil ? nil : "Delete secret",
            onDestructive: key == nil ? nil : { if !submission.isBusy { submission = .confirmingDelete } }
        ) {
            SettingsSheetCard {
                if key == nil {
                    SettingsTextField(
                        title: "Name",
                        prompt: "STRIPE_API_KEY",
                        text: $name,
                        capitalization: .characters,
                        accessibilityLabel: "Secret name"
                    )
                } else {
                    SettingsReadOnlyField(title: "Name", value: name)
                }

                SettingsTextField(
                    title: "Hosts",
                    prompt: "api.stripe.com",
                    text: $hostsText,
                    accessibilityLabel: "Hosts"
                )

                SettingsTextField(
                    title: "Value",
                    prompt: key == nil ? "Value" : "New value",
                    text: $value,
                    isSecure: true,
                    accessibilityLabel: "Secret value"
                )
            }

            if let problem = shownProblem {
                SettingsProblemText(problem)
            }

            if let serverError = submission.serverError {
                DSBannerCard(serverError, style: .error(systemImage: "exclamationmark.triangle"))
            }
        }
        .confirmationDialog(
            "Delete \(name)?",
            isPresented: Binding(
                get: { submission == .confirmingDelete },
                set: { if !$0 && submission == .confirmingDelete { submission = .idle } }
            ),
            titleVisibility: .visible
        ) {
            Button("Delete secret", role: .destructive) { delete() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Its value is gone for good. Add it again with a new one.")
        }
    }

    private var hosts: [String] {
        EnvironmentRules.hosts(from: hostsText)
    }

    private var validationProblem: String? {
        (key == nil ? EnvironmentRules.secretNameProblem(name) : nil)
            ?? EnvironmentRules.hostsProblem(hosts)
            ?? EnvironmentRules.secretValueProblem(value)
    }

    private var shownProblem: String? {
        if showsProblems { return validationProblem }
        if key == nil, !name.isEmpty, let problem = EnvironmentRules.secretNameProblem(name) { return problem }
        if !hostsText.isEmpty, let problem = EnvironmentRules.hostsProblem(hosts) { return problem }
        if !value.isEmpty, let problem = EnvironmentRules.secretValueProblem(value) { return problem }
        return nil
    }

    private func save() {
        guard !submission.isBusy else { return }
        showsProblems = true
        guard validationProblem == nil else {
            submission = .idle
            return
        }

        submission = .saving

        Task {
            do {
                try await store.setNetworkSecret(name, value: value, hosts: hosts, in: environment)
                value = ""
                dismiss()
            } catch {
                submission = .failed(ServiceError(thrown: error).settingsMessage)
            }
        }
    }

    private func delete() {
        guard !submission.isBusy, let key else { return }
        value = ""
        submission = .deleting

        Task {
            do {
                try await store.deleteNetworkSecret(key, in: environment)
                dismiss()
            } catch {
                submission = .failed(ServiceError(thrown: error).settingsMessage)
            }
        }
    }
}

// MARK: - Add an environment

/// Asks for one name and creates the environment. A name that already exists is answered unchanged by the server.
struct NewEnvironmentSheet: View {
    let store: EnvironmentStore

    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var showsProblem = false
    @State private var submission: SheetSubmission = .idle

    var body: some View {
        SettingsSheetLayout(
            title: "New environment",
            saveTitle: "Create",
            isSaving: submission.isBusy,
            onSave: create
        ) {
            SettingsSheetCard {
                SettingsTextField(
                    title: "Name",
                    prompt: "staging",
                    text: $name,
                    accessibilityLabel: "Environment name",
                    isCode: false
                )
            }

            if let problem = shownProblem {
                SettingsProblemText(problem)
            }

            if let serverError = submission.serverError {
                DSBannerCard(serverError, style: .error(systemImage: "exclamationmark.triangle"))
            }
        }
    }

    private var trimmedName: String {
        name.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var shownProblem: String? {
        if showsProblem { return EnvironmentRules.environmentNameProblem(trimmedName) }
        if !name.isEmpty, let problem = EnvironmentRules.environmentNameProblem(trimmedName) { return problem }
        return nil
    }

    private func create() {
        guard !submission.isBusy else { return }
        showsProblem = true
        guard EnvironmentRules.environmentNameProblem(trimmedName) == nil else {
            submission = .idle
            return
        }

        submission = .saving

        Task {
            do {
                try await store.create(trimmedName)
                dismiss()
            } catch {
                submission = .failed(ServiceError(thrown: error).settingsMessage)
            }
        }
    }
}

// MARK: - Sheet pieces

/// A sheet's header, scrolling content and one or two bottom actions. Medium detent by default; it grows to large for
/// the tallest form and the keyboard.
private struct SettingsSheetLayout<Content: View>: View {
    let title: String
    let saveTitle: String
    let isSaving: Bool
    let onSave: () -> Void
    let destructiveTitle: String?
    let onDestructive: (() -> Void)?
    let content: Content

    @Environment(\.dismiss) private var dismiss

    init(
        title: String,
        saveTitle: String,
        isSaving: Bool,
        onSave: @escaping () -> Void,
        destructiveTitle: String? = nil,
        onDestructive: (() -> Void)? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.saveTitle = saveTitle
        self.isSaving = isSaving
        self.onSave = onSave
        self.destructiveTitle = destructiveTitle
        self.onDestructive = onDestructive
        self.content = content()
    }

    var body: some View {
        VStack(spacing: 0) {
            DSSheetHeader(title: title, leadingIcon: .close, onLeading: { dismiss() })
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.bottom, DSSpacing.md)

            ScrollView {
                VStack(alignment: .leading, spacing: DSSpacing.md) {
                    content
                }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.bottom, DSSpacing.lg)
            }

            VStack(spacing: DSSpacing.sm) {
                DSPrimaryButton(
                    saveTitle,
                    style: .accent,
                    size: .regular,
                    fullWidth: true,
                    isLoading: isSaving,
                    action: onSave
                )

                if let destructiveTitle, let onDestructive {
                    Button(action: onDestructive) {
                        Text(destructiveTitle)
                            .font(DSType.body)
                            .foregroundStyle(DSColor.statusError)
                            .frame(maxWidth: .infinity, minHeight: DSSize.minTapTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isSaving)
                    .opacity(isSaving ? 0.45 : 1)
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.sm)
            .padding(.bottom, DSSpacing.sm)
        }
        .background(DSColor.background.ignoresSafeArea())
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.hidden)
        .interactiveDismissDisabled(isSaving)
    }
}

/// The fields inside a sheet, on one surface card.
private struct SettingsSheetCard<Content: View>: View {
    let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.lg) {
            content
        }
        .padding(DSSpacing.lg)
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
    }
}

/// One labelled field. Names use capitals and never autocorrect; values and hosts do neither.
private struct SettingsTextField: View {
    let title: String
    let prompt: String
    @Binding var text: String
    var isSecure = false
    var capitalization: TextInputAutocapitalization = .never
    var accessibilityLabel: String? = nil
    /// A variable's or secret's name, value or host, set in the code font. An environment's own name is not.
    var isCode = true

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Text(title)
                .font(DSType.footnoteStrong)
                .foregroundStyle(DSColor.textSecondary)
                .accessibilityHidden(true)

            Group {
                if isSecure {
                    SecureField(prompt, text: $text)
                } else {
                    TextField(prompt, text: $text)
                }
            }
            .font(isCode ? DSType.code : DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .textInputAutocapitalization(capitalization)
            .autocorrectionDisabled()
            .padding(.horizontal, DSSpacing.md)
            .frame(minHeight: DSSize.minTapTarget)
            .background(
                DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
            )
            .accessibilityLabel(accessibilityLabel ?? title)
        }
    }
}

/// A field whose value can't change because it is part of the route that names the thing.
private struct SettingsReadOnlyField: View {
    let title: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Text(title)
                .font(DSType.footnoteStrong)
                .foregroundStyle(DSColor.textSecondary)
                .accessibilityHidden(true)

            Text(value)
                .font(DSType.code)
                .foregroundStyle(DSColor.textPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, DSSpacing.md)
                .padding(.vertical, DSSpacing.md)
                .background(
                    DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
                )
                .accessibilityLabel("\(title), \(value)")
        }
    }
}

private struct SettingsProblemText: View {
    let text: String

    init(_ text: String) {
        self.text = text
    }

    var body: some View {
        Text(text)
            .font(DSType.footnote)
            .foregroundStyle(DSColor.statusError)
            .fixedSize(horizontal: false, vertical: true)
    }
}
