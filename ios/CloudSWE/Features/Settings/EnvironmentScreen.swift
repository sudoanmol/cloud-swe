import SwiftUI

/// Environment: one environment's variables, its write-only network secrets, and deleting it. Variables and
/// secrets are sorted by name because the server sends each as a JSON object with no order.
struct EnvironmentScreen: View {
    let store: EnvironmentStore
    let name: String

    @Environment(Navigator.self) private var navigator

    @State private var edit: EntrySheet.Edit?
    @State private var isConfirmingDelete = false
    @State private var isDeleting = false
    @State private var deleteError: String?

    var body: some View {
        VStack(spacing: 0) {
            DSSheetHeader(title: "Environment", showsGrabber: false) {
                DSGlassCircleButton(icon: .back) { navigator.back() }
            } trailing: {}
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.lineGap)

            ScrollView {
                content
                    .padding(.bottom, DSSpacing.xxxl)
            }
            .refreshable { await store.environments.refresh() }
        }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task { await store.environments.refresh() }
        .sheet(item: $edit) { EntrySheet(environment: name, edit: $0, store: store) }
        .confirmationDialog(
            "Delete \(name)?", isPresented: $isConfirmingDelete, titleVisibility: .visible
        ) {
            Button("Delete environment", role: .destructive) { deleteEnvironment() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This can't be undone. Chats using it start without its variables and secrets.")
        }
        .alert("Couldn't delete the environment", isPresented: Binding(isPresent: $deleteError)) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(deleteError ?? "")
        }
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
                    message: error.sentence,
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
                DSBannerCard(title: failure.sentence, style: .compact(systemImage: "exclamationmark.triangle"))
                    .padding(.horizontal, DSSpacing.screenMargin)
                    .padding(.bottom, DSSpacing.md)
            }

            section("Variables · the agent can read these", adds: .variable) {
                ForEach(environment.variables.sorted { $0.key < $1.key }, id: \.key) { key, variable in
                    EntryRow(
                        name: key, trailing: Text(variable.value).font(DSType.codeSmall),
                        spoken: "\(key), \(variable.value)", hint: "Edit variable"
                    ) {
                        edit = EntrySheet.Edit(kind: .variable, key: key)
                    }
                }
            }
            section("Secrets · the agent can't read these", adds: .secret) {
                ForEach(environment.networkSecrets.sorted { $0.key < $1.key }, id: \.key) { key, secret in
                    EntryRow(
                        name: key, hosts: secret.hosts, trailing: Text("Replace").font(DSType.detail),
                        spoken: "\(key). \(EnvironmentRules.hostsSummary(secret.hosts)).", hint: "Replace the value"
                    ) {
                        edit = EntrySheet.Edit(kind: .secret, key: key)
                    }
                }
            }
            .padding(.top, DSSpacing.sectionGap)
            deleteSection
        }
    }

    private func section(
        _ title: String, adds kind: EntrySheet.Kind, @ViewBuilder rows: () -> some View
    ) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSSectionHeader(title)
            DSGroupedCard {
                rows()
                DSActionRow(title: "Add \(kind.rawValue)", style: .accent(systemImage: "plus")) {
                    edit = EntrySheet.Edit(kind: kind)
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
    }

    private var deleteSection: some View {
        DSGroupedCard {
            DSActionRow(title: "Delete environment", style: .destructive) { isConfirmingDelete = true }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.xl)
        .opacity(isDeleting ? 0.45 : 1)
        .disabled(isDeleting)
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
                deleteError = ServiceError(thrown: error).sentence
                isDeleting = false
            }
        }
    }
}

/// A variable with its value, or a secret with where it may be sent and "Replace". Tapping edits it in a sheet.
private struct EntryRow: View {
    let name: String
    var hosts: [String]?
    let trailing: Text
    let spoken: String
    let hint: String
    let action: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let isLarge = dynamicTypeSize.isAccessibilitySize
        VStack(spacing: 0) {
            Button(action: action) {
                DSAdaptiveRow(spacing: 0) {
                    VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                        Text(name)
                            .font(DSType.code)
                            .foregroundStyle(DSColor.textPrimary)
                        if let hosts {
                            Text(hostsLine(hosts))
                                .font(DSType.footnote)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    if !isLarge { Spacer(minLength: DSSpacing.md) }
                    trailing
                }
                .foregroundStyle(DSColor.textTertiary)
                .lineLimit(isLarge || hosts != nil ? nil : 1)
                .padding(.vertical, DSSpacing.md)
                .padding(.horizontal, DSSpacing.lg)
                .frame(maxWidth: .infinity, minHeight: DSSize.rowHeight, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(DSPressButtonStyle(.row))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(spoken)
            .accessibilityHint(hint)

            Rectangle()
                .fill(DSColor.separatorSubtle)
                .frame(height: DSSize.hairline)
                .padding(.horizontal, DSSpacing.lg)
        }
    }

    /// The summary, with the host in the code font.
    private func hostsLine(_ hosts: [String]) -> AttributedString {
        var line = AttributedString(EnvironmentRules.hostsSummary(hosts))
        if let host = hosts.first.flatMap({ line.range(of: $0) }) { line[host].font = DSType.codeSmall }
        return line
    }
}
