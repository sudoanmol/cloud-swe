import SwiftUI

/// 06 Settings: who is signed in, the model key and default model, GitHub access, environments, appearance, and sign
/// out. Every row is real: it opens its screen, asks for a name or writes the stored choice.
struct SettingsScreen: View {
    let environmentStore: EnvironmentStore
    let modelKeyStore: ModelKeyStore
    let accountStore: AccountStore
    let auth: any Authenticating

    @Environment(Navigator.self) private var navigator
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @AppStorage(SettingsDefaults.modelKey) private var defaultModel = SettingsDefaults.model
    @AppStorage(SettingsDefaults.effortKey) private var defaultEffort = SettingsDefaults.effort
    @AppStorage(SettingsAppearance.storageKey) private var appearance = SettingsAppearance.defaultValue

    @State private var isConfirmingSignOut = false
    @State private var isNamingEnvironment = false

    init(
        environmentStore: EnvironmentStore,
        modelKeyStore: ModelKeyStore,
        accountStore: AccountStore,
        auth: any Authenticating
    ) {
        self.environmentStore = environmentStore
        self.modelKeyStore = modelKeyStore
        self.accountStore = accountStore
        self.auth = auth
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text("Settings")
                    .dsScreenTitleStyle()
                    .padding(.horizontal, DSSpacing.contentMargin)
                    .padding(.top, 54)

                SettingsAccountCard(store: accountStore)
                    .padding(.horizontal, DSSpacing.screenMargin)
                    .padding(.top, DSSpacing.lg)

                if let failure = loadFailure {
                    failureNotice(failure)
                }

                modelSection
                sandboxSection
                signOutSection
            }
            .padding(.bottom, 96)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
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
                Button {
                    navigator.open(.apiKey)
                } label: {
                    DSSettingsRow(
                        title: "Anthropic key",
                        value: keyValue,
                        isValueMonospaced: true,
                        badgeSystemImage: "key",
                        badgeTone: .key,
                        showsSeparator: true
                    )
                }
                .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
                .redacted(reason: keyIsLoading ? .placeholder : [])

                Button {
                    navigator.present(.modelPicker)
                } label: {
                    DSSettingsRow(
                        title: "Default model",
                        value: SettingsDefaults.summary(model: defaultModel, effort: defaultEffort),
                        badgeSystemImage: "star",
                        badgeTone: .model
                    )
                    // The row would break its label over two lines to give a long value room; both shrink instead.
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    .minimumScaleFactor(dynamicTypeSize.isAccessibilitySize ? 1 : 0.75)
                }
                .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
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
                .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))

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
            .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
        } else {
            Menu {
                if environmentIsLoading {
                    Button("Loading environments…") {}
                        .disabled(true)
                } else if environmentRows.isEmpty {
                    Button("No environments yet") {}
                        .disabled(true)
                } else {
                    ForEach(environmentRows) { environment in
                        Button(environment.name) {
                            navigator.open(.environment(name: environment.name))
                        }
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
            isValueMonospaced: true,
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

    private var environmentRows: [EnvironmentView] {
        environmentStore.environments.rows
    }

    private var environmentIsLoading: Bool {
        if case .loading = environmentStore.environments.state { return true }
        return false
    }

    private var environmentCountValue: String {
        switch environmentStore.environments.state {
        case .loading: ""
        case .failed: "Try again"
        case .loaded(let rows): String(rows.count)
        }
    }

    private var keyIsLoading: Bool {
        if case .loading = modelKeyStore.status { return true }
        return false
    }

    private var keyValue: String {
        switch modelKeyStore.status {
        case .loading:
            "Added"
        case .failed:
            "Not loaded"
        case .loaded(let status):
            switch status.source.known {
            case .client:
                "Added"
            case .worker:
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

        if case .failed(let error) = modelKeyStore.status { return error }
        return modelKeyStore.failure
    }

    /// The account is read once and kept for the session; pull to refresh reads it again.
    @MainActor private func load(refreshingAccount: Bool = false) async {
        async let environments: Void = environmentStore.environments.refresh()
        async let key: Void = modelKeyStore.refresh()
        async let account: Void = refreshingAccount ? accountStore.refresh() : accountStore.load()
        _ = await (environments, key, account)
    }
}

/// The account card at the top: the GitHub profile picture and the GitHub login. The picture is the gradient while
/// it loads, or when it can't.
private struct SettingsAccountCard: View {
    let store: AccountStore

    var body: some View {
        HStack(spacing: DSSpacing.ml) {
            avatar

            Text(title)
                .font(DSType.rowTitleSemibold)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(1)
                .redacted(reason: store.account.value == nil && store.error == nil ? .placeholder : [])
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, DSSpacing.ml)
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
