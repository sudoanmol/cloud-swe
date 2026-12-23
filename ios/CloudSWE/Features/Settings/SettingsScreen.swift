import SwiftUI

/// Settings: who is signed in, each provider's key and the default model, GitHub access, environments, appearance and
/// sign out.
struct SettingsScreen: View {
    let app: AppModel

    @Environment(Navigator.self) private var navigator
    @Environment(\.openURL) private var openURL

    @DefaultModelChoice private var storedChoice
    @AppStorage(SettingsAppearance.storageKey) private var appearance = SettingsAppearance.system

    @State private var isConfirmingSignOut = false
    @State private var isNamingEnvironment = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                SettingsAccountCard(store: app.account)
                    .padding(.horizontal, DSSpacing.screenMargin)
                    .padding(.top, DSSpacing.sm)

                if let loadFailure { failureNotice(loadFailure) }
                modelSection
                sandboxSection
                signOutSection
            }
            .padding(.bottom, DSSpacing.xxxl)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(DSColor.background.ignoresSafeArea())
        .tabTitle("Settings")
        .refreshable { await load(refreshingAccount: true) }
        .task { await load() }
        .sheet(isPresented: $isNamingEnvironment) {
            NewEnvironmentSheet(store: app.environments)
        }
        .confirmationDialog("Sign out?", isPresented: $isConfirmingSignOut, titleVisibility: .visible) {
            Button("Sign out", role: .destructive) { app.signOut() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("You'll need to sign in with GitHub again.")
        }
    }

    // MARK: Sections

    private func section(_ title: String, @ViewBuilder rows: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSSectionHeader(title)
            DSGroupedCard { rows() }
                .padding(.horizontal, DSSpacing.screenMargin)
        }
        .padding(.top, DSSpacing.sectionGap)
    }

    private var modelSection: some View {
        section("Model") {
            ForEach(ModelProvider.allCases) { provider in
                Button {
                    navigator.open(.apiKey(provider))
                } label: {
                    DSSettingsRow(
                        title: "\(provider.displayName) key", value: keyValue(provider), badgeSystemImage: "key",
                        badgeColor: DSColor.badgeKey, showsSeparator: true)
                }
                .buttonStyle(DSPressButtonStyle(.row))
                .redacted(reason: app.modelKeys[provider].state == .loading ? .placeholder : [])
            }

            Button {
                navigator.open(.modelPicker)
            } label: {
                // The longer names, such as "Gemini 4 Carbon · Medium", go below the title instead of being cut.
                ViewThatFits(in: .horizontal) {
                    DSSettingsRow(
                        title: "Default model", value: defaultModel, badgeSystemImage: "star",
                        badgeColor: DSColor.badgeModel)
                    DSSettingsRow(
                        title: "Default model", subtitle: defaultModel, badgeSystemImage: "star",
                        badgeColor: DSColor.badgeModel)
                }
            }
            .buttonStyle(DSPressButtonStyle(.row))
            .redacted(reason: app.catalogue.answer.state == .loading ? .placeholder : [])
        }
    }

    private var sandboxSection: some View {
        section("GitHub & sandbox") {
            Button {
                openURL(URL(string: "https://github.com/settings/installations")!)
            } label: {
                DSSettingsRow(
                    title: "GitHub access", value: "Manage", badgeSystemImage: "folder", badgeColor: DSColor.badgeRepo,
                    showsSeparator: true)
            }
            .buttonStyle(DSPressButtonStyle(.row))

            environmentsRow

            Menu {
                Picker("Appearance", selection: $appearance) {
                    ForEach(SettingsAppearance.allCases) { option in
                        Text(option.title).tag(option)
                    }
                }
                .pickerStyle(.inline)
            } label: {
                DSSettingsRow(
                    title: "Appearance", value: appearance.title, badgeSystemImage: "sun.max",
                    badgeColor: DSColor.badgeAppearance)
            }
        }
    }

    @ViewBuilder private var environmentsRow: some View {
        let names = app.environments.names
        if case .failed = app.environments.environments.state {
            Button {
                Task { await app.environments.environments.refresh() }
            } label: {
                environmentsLabel("Try again")
            }
            .buttonStyle(DSPressButtonStyle(.row))
        } else {
            Menu {
                if let names, !names.isEmpty {
                    ForEach(names, id: \.self) { name in
                        Button(name) { navigator.open(.environment(name: name)) }
                    }
                } else {
                    Button(names == nil ? "Loading environments…" : "No environments yet") {}
                        .disabled(true)
                }

                Divider()

                Button("Add environment…") { isNamingEnvironment = true }
            } label: {
                environmentsLabel(names.map { String($0.count) } ?? "")
                    .redacted(reason: names == nil ? .placeholder : [])
            }
        }
    }

    private func environmentsLabel(_ value: String) -> some View {
        DSSettingsRow(
            title: "Environments", value: value, badgeSystemImage: "cloud", badgeColor: DSColor.badgeEnvironment,
            showsSeparator: true)
    }

    private var signOutSection: some View {
        DSGroupedCard {
            DSActionRow(title: "Sign out", style: .destructive) { isConfirmingSignOut = true }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.sectionGap)
    }

    private func failureNotice(_ failure: ServiceError) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSBannerCard(title: failure.sentence, style: .compact(systemImage: "exclamationmark.triangle"))

            DSSecondaryButton(title: "Try again", style: .outlined) {
                Task { await load() }
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.lg)
    }

    // MARK: State

    /// "Opus 5.6 · High".
    private var defaultModel: String {
        let choice = app.catalogue.offered(storedChoice)
        return [app.catalogue.name(of: choice), choice.effort?.displayName].compactMap(\.self).joined(separator: " · ")
    }

    private func keyValue(_ provider: ModelProvider) -> String {
        switch app.modelKeys[provider].state {
        case .loading: "Added"
        case .failed: "Not loaded"
        case .loaded(let status):
            switch status.source.known {
            case .client: "Added"
            case .server: "Server key"
            case .disabled: "Off"
            case .noKey: "Not added"
            case nil: status.configured ? "Added" : "Not added"
            }
        }
    }

    /// The first load that failed, for the notice under the account card.
    private var loadFailure: ServiceError? {
        app.environments.environments.error ?? app.account.github.error ?? app.modelKeys.error
            ?? app.catalogue.answer.error
    }

    /// The account is read once and kept for the session; pull to refresh reads it again.
    private func load(refreshingAccount: Bool = false) async {
        async let environments: Void = app.environments.environments.refresh()
        async let models: Void = app.catalogue.answer.refresh()
        async let keys: Void = app.modelKeys.refresh()
        async let account: Void = refreshingAccount ? app.account.refresh() : app.account.load()
        _ = await (environments, models, keys, account)
    }
}

/// The account card at the top: the GitHub profile picture and the GitHub login. The picture is the gradient while
/// it loads, or when it can't.
private struct SettingsAccountCard: View {
    let store: AccountStore

    var body: some View {
        HStack(spacing: DSSpacing.md) {
            avatar
            // Without a login the card still says whose it is.
            Text(store.github.value?.login ?? (isLoading ? "username" : "GitHub account"))
                .font(DSType.bodyStrong)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(1)
                .redacted(reason: isLoading ? .placeholder : [])
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(DSSpacing.lg)
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
    }

    private var isLoading: Bool { store.github.value == nil && store.github.error == nil }

    private var avatar: some View {
        ZStack {
            LinearGradient(
                colors: [DSColor.badgeKey, DSColor.badgeModel], startPoint: .topLeading, endPoint: .bottomTrailing)

            if let image = store.avatar {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                Image(systemName: "person.fill")
                    .font(.system(size: 22, weight: .medium))
                    .foregroundStyle(DSColor.badgeIconForeground)
            }
        }
        .frame(width: 52, height: 52)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }

    private var accessibilityLabel: String {
        if let login = store.github.value?.login { return "Signed in as \(login)" }
        return isLoading ? "Loading your GitHub account" : "GitHub account"
    }
}
