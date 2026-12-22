import SwiftUI

/// Settings: who is signed in, each provider's key and the default model, GitHub access, environments, appearance, and sign
/// out. Every row is real: it opens its screen, asks for a name or writes the stored choice.
struct SettingsScreen: View {
    let environmentStore: EnvironmentStore
    let catalogue: ModelCatalogue
    let modelKeys: ModelKeyStore
    let accountStore: AccountStore
    let auth: any Authenticating

    @Environment(Navigator.self) private var navigator
    @Environment(\.openURL) private var openURL

    @DefaultModelChoice private var storedChoice
    @AppStorage(SettingsAppearance.storageKey) private var appearance = SettingsAppearance.defaultValue

    @State private var isConfirmingSignOut = false
    @State private var isNamingEnvironment = false

    init(
        environmentStore: EnvironmentStore,
        catalogue: ModelCatalogue,
        modelKeys: ModelKeyStore,
        accountStore: AccountStore,
        auth: any Authenticating
    ) {
        self.environmentStore = environmentStore
        self.catalogue = catalogue
        self.modelKeys = modelKeys
        self.accountStore = accountStore
        self.auth = auth
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                SettingsAccountCard(store: accountStore)
                    .padding(.horizontal, DSSpacing.screenMargin)
                    .padding(.top, DSSpacing.sm)

                if let failure = loadFailure {
                    failureNotice(failure)
                }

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
            NewEnvironmentSheet(store: environmentStore)
        }
        .confirmationDialog("Sign out?", isPresented: $isConfirmingSignOut, titleVisibility: .visible) {
            Button("Sign out", role: .destructive) { auth.signOut() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("You'll need to sign in with GitHub again.")
        }
    }

    // MARK: Sections

    private var modelSection: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSSectionHeader("Model")

            DSGroupedCard {
                ForEach(ModelProvider.allCases) { provider in
                    Button {
                        navigator.open(.apiKey(provider))
                    } label: {
                        DSSettingsRow(
                            title: "\(provider.displayName) key",
                            value: keyValue(provider),
                            badgeSystemImage: "key",
                            badgeTone: .key,
                            showsSeparator: true
                        )
                    }
                    .buttonStyle(DSPressButtonStyle(.row))
                    .redacted(reason: modelKeys.status(provider) == .loading ? .placeholder : [])
                }

                Button {
                    navigator.present(.modelPicker)
                } label: {
                    // The longer names, such as "Gemini 4 Carbon · Medium", go below the title instead of being cut.
                    ViewThatFits(in: .horizontal) {
                        DSSettingsRow(
                            title: "Default model", value: defaultModel, badgeSystemImage: "star", badgeTone: .model)
                        DSSettingsRow(
                            title: "Default model", subtitle: defaultModel, badgeSystemImage: "star", badgeTone: .model)
                    }
                }
                .buttonStyle(DSPressButtonStyle(.row))
                .redacted(reason: catalogue.answer == .loading ? .placeholder : [])
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
        .padding(.top, DSSpacing.sectionGap)
    }

    private var sandboxSection: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSSectionHeader("GitHub & sandbox")

            DSGroupedCard {
                Button {
                    if let url = URL(string: "https://github.com/settings/installations") {
                        openURL(url)
                    }
                } label: {
                    DSSettingsRow(
                        title: "GitHub access",
                        value: "Manage",
                        badgeSystemImage: "folder",
                        badgeTone: .repo,
                        showsSeparator: true
                    )
                }
                .buttonStyle(DSPressButtonStyle(.row))

                environmentsRow

                appearanceRow
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
        .padding(.top, DSSpacing.sectionGap)
    }

    @ViewBuilder private var environmentsRow: some View {
        if case .failed = environmentStore.environments.state {
            Button {
                Task { await environmentStore.environments.refresh() }
            } label: {
                environmentsLabel(value: "Try again")
            }
            .buttonStyle(DSPressButtonStyle(.row))
        } else {
            Menu {
                if environmentIsLoading {
                    Button("Loading environments…") {}
                        .disabled(true)
                } else if environmentNames.isEmpty {
                    Button("No environments yet") {}
                        .disabled(true)
                } else {
                    ForEach(environmentNames, id: \.self) { name in
                        Button(name) { navigator.open(.environment(name: name)) }
                    }
                }

                Divider()

                Button("Add environment…") { isNamingEnvironment = true }
            } label: {
                environmentsLabel(value: environmentCountValue)
                    .redacted(reason: environmentIsLoading ? .placeholder : [])
            }
        }
    }

    private func environmentsLabel(value: String) -> some View {
        DSSettingsRow(
            title: "Environments",
            value: value,
            badgeSystemImage: "cloud",
            badgeTone: .environment,
            showsSeparator: true
        )
    }

    private var appearanceRow: some View {
        Menu {
            Picker("Appearance", selection: $appearance) {
                ForEach(SettingsAppearance.allCases) { option in
                    Text(option.title).tag(option.rawValue)
                }
            }
            .pickerStyle(.inline)
        } label: {
            DSSettingsRow(
                title: "Appearance",
                value: currentAppearance.title,
                badgeSystemImage: "sun.max",
                badgeTone: .appearance
            )
        }
    }

    private var signOutSection: some View {
        DSGroupedCard {
            DSActionRow("Sign out", style: .destructive) { isConfirmingSignOut = true }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.sectionGap)
    }

    private func failureNotice(_ failure: ServiceError) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSBannerCard(failure.settingsMessage, style: .compact(systemImage: "exclamationmark.triangle"))

            DSSecondaryButton("Try again", style: .outlined) {
                Task { await load() }
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.lg)
    }

    // MARK: State

    private var currentAppearance: SettingsAppearance {
        SettingsAppearance(rawValue: appearance) ?? .system
    }

    /// The server's names, or the last launch's until it answers.
    private var environmentNames: [String] {
        environmentStore.names ?? []
    }

    private var environmentIsLoading: Bool {
        environmentStore.names == nil
    }

    private var environmentCountValue: String {
        environmentStore.names.map { String($0.count) } ?? ""
    }

    /// "Opus 5.6 · High".
    private var defaultModel: String {
        let choice = catalogue.offered(storedChoice)
        return [catalogue.name(of: choice), choice.effort?.displayName].compactMap(\.self).joined(separator: " · ")
    }

    private func keyValue(_ provider: ModelProvider) -> String {
        switch modelKeys.status(provider) {
        case .loading:
            "Added"
        case .failed:
            "Not loaded"
        case .loaded(let status):
            switch status.source.known {
            case .client:
                "Added"
            case .server:
                "Server key"
            case .disabled:
                "Off"
            case .noKey:
                "Not added"
            case nil:
                status.configured ? "Added" : "Not added"
            }
        }
    }

    /// The first load that failed, for the notice under the account card.
    private var loadFailure: ServiceError? {
        if let error = environmentStore.environments.error { return error }
        if let error = accountStore.error { return error }

        return modelKeys.error ?? catalogue.error
    }

    /// The account is read once and kept for the session; pull to refresh reads it again.
    @MainActor private func load(refreshingAccount: Bool = false) async {
        async let environments: Void = environmentStore.environments.refresh()
        async let models: Void = catalogue.refresh()
        async let keys: Void = modelKeys.refresh()
        async let account: Void = refreshingAccount ? accountStore.refresh() : accountStore.load()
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

            Text(title)
                .font(DSType.bodyStrong)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(1)
                .redacted(reason: store.account.value == nil && store.error == nil ? .placeholder : [])
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, DSSpacing.lg)
        .padding(.horizontal, DSSpacing.lg)
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
    }

    /// The login. Without it the card still says whose it is.
    private var title: String {
        store.account.value?.login ?? (store.error == nil ? "username" : "GitHub account")
    }

    private var avatar: some View {
        ZStack {
            LinearGradient(
                colors: [DSColor.badgeKey, DSColor.badgeModel],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )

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
        if let login = store.account.value?.login { return "Signed in as \(login)" }
        return store.error == nil ? "Loading your GitHub account" : "GitHub account"
    }
}
