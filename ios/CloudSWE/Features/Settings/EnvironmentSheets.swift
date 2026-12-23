import SwiftUI

/// Adds a variable or a secret to an environment, or changes one's value. Its name is its route, so changing the name
/// means deleting it and adding another. A secret's value lives only in this sheet's state: it is sent, never shown
/// again, and never kept by a store.
struct EntrySheet: View {
    enum Kind: String { case variable, secret }

    /// What the sheet opens for. Without a key it adds one.
    struct Edit: Identifiable {
        let kind: Kind
        var key: String?

        var id: String { "\(kind.rawValue) \(key ?? "")" }
    }

    let environment: String
    let edit: Edit
    let store: EnvironmentStore

    @State private var name: String
    @State private var value: String

    init(environment: String, edit: Edit, store: EnvironmentStore) {
        self.environment = environment
        self.edit = edit
        self.store = store
        let saved = store.environment(named: environment)
        _name = State(initialValue: edit.key ?? "")
        _value = State(
            initialValue: edit.kind == .secret ? "" : edit.key.flatMap { saved?.variables[$0]?.value } ?? "")
    }

    var body: some View {
        let isNew = edit.key == nil
        let (title, saveTitle) =
            switch (edit.kind, isNew) {
            case (.variable, true): ("Add variable", "Save")
            case (.variable, false): ("Edit variable", "Save")
            case (.secret, true): ("Add secret", "Add secret")
            case (.secret, false): ("Replace secret", "Replace")
            }
        let valueProblem =
            isSecret ? EnvironmentRules.secretValueProblem(value) : EnvironmentRules.variableValueProblem(value)
        SettingsSheet(
            title: title, saveTitle: saveTitle,
            checks: [(name, isNew ? EnvironmentRules.nameProblem(name) : nil), (value, valueProblem)],
            save: save,
            deletion: edit.key.map { key in
                (key, edit.kind.rawValue, isSecret ? "This can't be undone." : nil, { try await delete(key) })
            }
        ) {
            SettingsField("Name") {
                if isNew {
                    TextField(isSecret ? "STRIPE_API_KEY" : "API_KEY", text: $name)
                        .textInputAutocapitalization(.characters)
                        .accessibilityLabel(isSecret ? "Secret name" : "Variable name")
                } else {
                    Text(name)
                        .padding(.vertical, DSSpacing.md)
                        .accessibilityLabel("Name, \(name)")
                }
            }
            if isSecret {
                SettingsField("Key") {
                    SecureField(isNew ? "Paste the key" : "Paste the new key", text: $value)
                        .accessibilityLabel("Secret key")
                }
            } else {
                SettingsField("Value") {
                    TextField("Value", text: $value)
                        .accessibilityLabel("Variable value")
                }
            }
        }
    }

    private var isSecret: Bool { edit.kind == .secret }

    private func save() async throws {
        if isSecret {
            try await store.setNetworkSecret(name, value: value, in: environment)
            // iOS offers to save what a secure field still holds when it goes away as a password.
            value = ""
        } else {
            try await store.setVariable(name, to: value, in: environment)
        }
    }

    private func delete(_ key: String) async throws {
        if isSecret {
            try await store.deleteNetworkSecret(key, in: environment)
        } else {
            try await store.deleteVariable(key, in: environment)
        }
    }
}

/// Asks for one name and creates the environment. A name that already exists is answered unchanged by the server.
struct NewEnvironmentSheet: View {
    let store: EnvironmentStore

    @State private var text = ""

    var body: some View {
        let name = text.trimmingCharacters(in: .whitespacesAndNewlines)
        SettingsSheet(
            title: "New environment", saveTitle: "Create",
            checks: [(text, EnvironmentRules.environmentNameProblem(name))],
            save: { try await store.create(name) }
        ) {
            SettingsField("Name", font: DSType.body) {
                TextField("staging", text: $text)
                    .accessibilityLabel("Environment name")
            }
        }
    }
}

/// A form in a sheet: its fields on one card, what is wrong with them, and Save, with Delete under it for what is
/// already saved. It closes once the server took the change. Medium detent by default; it grows to large for the
/// tallest form and the keyboard.
private struct SettingsSheet<Fields: View>: View {
    let title: String
    let saveTitle: String
    /// What each field holds, and what is wrong with it. An empty field is only faulted once Save is pressed.
    let checks: [(text: String, problem: String?)]
    let save: () async throws -> Void
    var deletion: (name: String, noun: String, warning: String?, action: () async throws -> Void)?
    @ViewBuilder let fields: Fields

    @Environment(\.dismiss) private var dismiss

    @State private var isWorking = false
    @State private var showsProblems = false
    @State private var failure: String?
    @State private var isConfirmingDelete = false

    var body: some View {
        VStack(spacing: 0) {
            DSSheetHeader(title: title) {
                DSGlassCircleButton(icon: .close, appearance: .subtle) { dismiss() }
            } trailing: {}
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.bottom, DSSpacing.md)

            ScrollView {
                VStack(alignment: .leading, spacing: DSSpacing.md) {
                    VStack(alignment: .leading, spacing: DSSpacing.lg) { fields }
                        .padding(DSSpacing.lg)
                        .background(
                            DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))

                    if let problem = checks.first(where: { $0.problem != nil && (showsProblems || !$0.text.isEmpty) }) {
                        Text(problem.problem ?? "")
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.statusError)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if let failure {
                        DSBannerCard(title: failure, style: .error(systemImage: "exclamationmark.triangle"))
                    }
                }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.bottom, DSSpacing.lg)
            }

            VStack(spacing: DSSpacing.sm) {
                DSPrimaryButton(title: saveTitle, fullWidth: true, isLoading: isWorking) {
                    showsProblems = true
                    failure = nil
                    if checks.allSatisfy({ $0.problem == nil }) { run(save) }
                }

                if let deletion {
                    Button {
                        isConfirmingDelete = true
                    } label: {
                        Text("Delete \(deletion.noun)")
                            .font(DSType.body)
                            .foregroundStyle(DSColor.statusError)
                            .frame(maxWidth: .infinity, minHeight: DSSize.minTapTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isWorking)
                    .opacity(isWorking ? 0.45 : 1)
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.vertical, DSSpacing.sm)
        }
        .background(DSColor.background.ignoresSafeArea())
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.hidden)
        .interactiveDismissDisabled(isWorking)
        .confirmationDialog(
            "Delete \(deletion?.name ?? "")?", isPresented: $isConfirmingDelete, titleVisibility: .visible,
            presenting: deletion
        ) { deletion in
            Button("Delete \(deletion.noun)", role: .destructive) { run(deletion.action) }
            Button("Cancel", role: .cancel) {}
        } message: { deletion in
            if let warning = deletion.warning { Text(warning) }
        }
    }

    private func run(_ change: @escaping () async throws -> Void) {
        isWorking = true
        failure = nil
        Task {
            do {
                try await change()
                dismiss()
            } catch {
                failure = ServiceError(thrown: error).sentence
                isWorking = false
            }
        }
    }
}

/// One labelled field. Names and values are set in the code font, and nothing autocorrects them.
private struct SettingsField<Field: View>: View {
    let title: String
    let font: Font
    let field: Field

    init(_ title: String, font: Font = DSType.code, @ViewBuilder field: () -> Field) {
        self.title = title
        self.font = font
        self.field = field()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Text(title)
                .font(DSType.footnoteStrong)
                .foregroundStyle(DSColor.textSecondary)
                .accessibilityHidden(true)

            field
                .font(font)
                .foregroundStyle(DSColor.textPrimary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .frame(maxWidth: .infinity, minHeight: DSSize.minTapTarget, alignment: .leading)
                .padding(.horizontal, DSSpacing.md)
                .background(
                    DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous))
        }
    }
}
