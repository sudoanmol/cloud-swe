import SwiftUI

/// 06b Environment: one environment's variables, its write-only network secrets, and deleting it. Variables and
/// secrets are sorted by name because the server sends each as a JSON object with no order.
struct EnvironmentScreen: View {
    let store: EnvironmentStore
    let name: String

    @Environment(Navigator.self) private var navigator

    @State private var variableEdit: VariableEdit?
    @State private var secretEdit: SecretEdit?
    @State private var isConfirmingDelete = false
    @State private var isDeleting = false
    @State private var deleteError: String?

    init(store: EnvironmentStore, name: String) {
        self.store = store
        self.name = name
    }

    var body: some View {
        VStack(spacing: 0) {
            header

            ScrollView {
                content
                    .padding(.bottom, DSSpacing.xxxl)
            }
            .refreshable { await store.environments.refresh() }
        }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task { await store.environments.refresh() }
        .sheet(item: $variableEdit) { edit in
            VariableEditorSheet(environment: name, key: edit.key, store: store)
        }
        .sheet(item: $secretEdit) { edit in
            NetworkSecretEditorSheet(environment: name, key: edit.key, store: store)
        }
        .confirmationDialog(
            "Delete \(name)?", isPresented: $isConfirmingDelete, titleVisibility: .visible
        ) {
            Button("Delete environment", role: .destructive) { deleteEnvironment() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This can't be undone. Chats using it start without its variables and secrets.")
        }
        .alert(
            "Couldn't delete the environment",
            isPresented: Binding(
                get: { deleteError != nil },
                set: { if !$0 { deleteError = nil } }
            )
        ) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(deleteError ?? "")
        }
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 0) {
            DSGlassCircleButton(.back) { navigator.back() }

            Spacer(minLength: DSSpacing.sm)

            Text("Environment")
                .font(DSType.bodyStrong)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: DSSpacing.sm)

            Color.clear
                .frame(width: DSSize.circleButton, height: DSSize.circleButton)
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.lineGap)
    }

    // MARK: Content

    @ViewBuilder private var content: some View {
        if let environment = store.environment(named: name) {
            environmentContent(environment)
        } else {
            switch store.environments.state {
            case .loading:
                ProgressView("Loading \(name)…")
                    .font(DSType.detail)
                    .tint(DSColor.accent)
                    .frame(maxWidth: .infinity)
                    .padding(.top, DSSpacing.emptyStateTop)
            case .failed(let error):
                DSEmptyStateView(
                    systemImage: "exclamationmark.triangle",
                    title: "Couldn't load \(name)",
                    message: error.settingsMessage,
                    actionTitle: "Try again",
                    action: { Task { await store.environments.refresh() } }
                )
                .padding(.top, DSSpacing.emptyStateTop)
            case .loaded:
                DSEmptyStateView(
                    systemImage: "tray",
                    title: "This environment is gone",
                    message: "It may have been deleted on another device.",
                    actionTitle: "Back",
                    action: { navigator.back() }
                )
                .padding(.top, DSSpacing.emptyStateTop)
            }
        }
    }

    private func environmentContent(_ environment: EnvironmentView) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(environment.name)
                .dsScreenTitleStyle()
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.top, DSSpacing.md)
                .padding(.bottom, DSSpacing.lg)

            if let failure = store.environments.failure {
                DSBannerCard(failure.settingsMessage, style: .compact(systemImage: "exclamationmark.triangle"))
                    .padding(.horizontal, DSSpacing.screenMargin)
                    .padding(.bottom, DSSpacing.md)
            }

            variablesSection(environment)
            secretsSection(environment)
            deleteSection
        }
    }

    // MARK: Variables

    private func variablesSection(_ environment: EnvironmentView) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            DSSectionHeader("Variables · the agent can read these")
                .padding(.bottom, DSSpacing.sm)

            DSGroupedCard {
                ForEach(variableKeys(environment), id: \.self) { key in
                    EnvironmentVariableRow(
                        name: key,
                        value: environment.variables[key]?.value ?? ""
                    ) {
                        variableEdit = VariableEdit(key: key)
                    }

                    separator
                }

                DSActionRow("Add variable", style: .accent(systemImage: "plus")) {
                    variableEdit = VariableEdit(key: nil)
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
    }

    private func variableKeys(_ environment: EnvironmentView) -> [String] {
        environment.variables.keys.sorted()
    }

    // MARK: Network secrets

    private func secretsSection(_ environment: EnvironmentView) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            DSSectionHeader("Network secrets · write-only")
                .padding(.bottom, DSSpacing.sm)

            DSGroupedCard {
                ForEach(secretKeys(environment), id: \.self) { key in
                    EnvironmentSecretRow(
                        name: key,
                        hosts: environment.networkSecrets[key]?.hosts ?? []
                    ) {
                        secretEdit = SecretEdit(key: key)
                    }

                    separator
                }

                DSActionRow("Add secret", style: .accent(systemImage: "plus")) {
                    secretEdit = SecretEdit(key: nil)
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
        .padding(.top, DSSpacing.sectionGap)
    }

    private func secretKeys(_ environment: EnvironmentView) -> [String] {
        environment.networkSecrets.keys.sorted()
    }

    private var deleteSection: some View {
        DSGroupedCard {
            DSActionRow("Delete environment", style: .destructive) {
                guard !isDeleting else { return }
                isConfirmingDelete = true
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.xl)
        .opacity(isDeleting ? 0.45 : 1)
        .disabled(isDeleting)
    }

    private var separator: some View {
        Rectangle()
            .fill(DSColor.separatorSubtle)
            .frame(height: DSSize.hairline)
            .padding(.horizontal, DSSpacing.lg)
    }

    // MARK: Delete

    private func deleteEnvironment() {
        guard !isDeleting else { return }
        isDeleting = true

        Task {
            do {
                try await store.delete(name)
                navigator.back()
            } catch {
                deleteError = ServiceError(thrown: error).settingsMessage
                isDeleting = false
            }
        }
    }
}

// MARK: - Rows

/// A variable row: the name and its visible value. Tapping edits it in a sheet.
private struct EnvironmentVariableRow: View {
    let name: String
    let value: String
    let action: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Button(action: action) {
            Group {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: DSSpacing.xs) {
                        nameText
                        valueText
                    }
                } else {
                    HStack(spacing: DSSpacing.md) {
                        nameText
                        Spacer(minLength: DSSpacing.md)
                        valueText
                    }
                }
            }
            .padding(.horizontal, DSSpacing.lg)
            .frame(minHeight: DSSize.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name), \(value)")
        .accessibilityHint("Edit variable")
    }

    private var nameText: some View {
        Text(name)
            .font(DSType.code)
            .foregroundStyle(DSColor.textPrimary)
            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
    }

    private var valueText: some View {
        Text(value)
            .font(DSType.codeSmall)
            .foregroundStyle(DSColor.textTertiary)
            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
    }
}

/// A network secret row: its name, where it may be sent, and Replace. Its value is never here to show.
private struct EnvironmentSecretRow: View {
    let name: String
    let hosts: [String]
    let action: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Button(action: action) {
            Group {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: DSSpacing.sm) {
                        details
                        replaceLabel
                    }
                } else {
                    HStack(spacing: DSSpacing.md) {
                        details
                        replaceLabel
                    }
                }
            }
            .padding(.vertical, DSSpacing.md)
            .padding(.horizontal, DSSpacing.lg)
            .frame(minHeight: DSSize.rowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name). \(EnvironmentRules.hostsSummary(hosts)).")
        .accessibilityHint("Replace the value")
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
            Text(name)
                .font(DSType.code)
                .foregroundStyle(DSColor.textPrimary)

            Text(EnvironmentRules.hostsSummary(hosts))
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textTertiary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// `EnvironmentRules.hostsSummary` with the host name in the code face.
    private var hostsLine: Text {
        guard let first = hosts.first else { return Text(EnvironmentRules.hostsSummary(hosts)) }
        let host = Text(first).font(DSType.codeSmall)
        if hosts.count == 1 { return Text("Only sent to \(host)") }
        return Text("Only sent to \(host) and \(hosts.count - 1) more")
    }

    private var replaceLabel: some View {
        Text("Replace")
            .font(DSType.detail)
            .foregroundStyle(DSColor.textTertiary)
    }
}

// MARK: - Sheet items

private struct VariableEdit: Identifiable {
    let key: String?
    var id: String { key ?? "new" }
}

private struct SecretEdit: Identifiable {
    let key: String?
    var id: String { key ?? "new" }
}
