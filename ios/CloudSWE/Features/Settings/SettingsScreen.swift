import SwiftUI

/// 06 Settings: who is signed in, the model key and default model, GitHub access, environments, appearance, and sign
/// out. Every row is real: it opens its screen, asks for a name or writes the stored choice.
struct SettingsScreen: View {
    let environmentStore: EnvironmentStore
    let modelKeyStore: ModelKeyStore
    let auth: any Authenticating
    let account: SettingsAccount?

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
        auth: any Authenticating,
        account: SettingsAccount? = nil
    ) {
        self.environmentStore = environmentStore
        self.modelKeyStore = modelKeyStore
        self.auth = auth
        self.account = account
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text("Settings")
                    .dsScreenTitleStyle()
                    .padding(.horizontal, DSSpacing.contentMargin)
                    .padding(.top, 54)

                SettingsAccountCard(account: account)
                    .padding(.horizontal, DSSpacing.screenMargin)
                    .padding(.top, DSSpacing.lg)

                if let failure = loadFailure {
                    failureNotice(failure)
                }

                modelSection
                sandboxSection
                signOutSection
                footer
            }
            .padding(.bottom, 96)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .refreshable { await load() }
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

    private var footer: some View {
        Text(SettingsBuild.versionLine())
            .font(DSType.monoSmall)
            .foregroundStyle(DSColor.textTertiary)
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.ms)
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

        if case .failed(let error) = modelKeyStore.status { return error }
        return modelKeyStore.failure
    }

    @MainActor private func load() async {
        async let environments: Void = environmentStore.environments.refresh()
        async let key: Void = modelKeyStore.refresh()
        _ = await (environments, key)
    }
}

/// The account card at the top: a gradient avatar with initials, the name, and the GitHub login. With no account it
/// says only that the app is signed in with GitHub, which is all the server tells us today.
private struct SettingsAccountCard: View {
    let account: SettingsAccount?

    var body: some View {
        HStack(spacing: DSSpacing.ml) {
            avatar

            VStack(alignment: .leading, spacing: 2) {
                if let account {
                    Text(account.name)
                        .font(DSType.rowTitleSemibold)
                        .foregroundStyle(DSColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)

                    HStack(spacing: DSSpacing.xs) {
                        Image(systemName: "person.crop.circle")
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.textTertiary)
                            .accessibilityHidden(true)

                        Text(account.login)
                            .font(DSType.caption)
                            .foregroundStyle(DSColor.textTertiary)
                            .lineLimit(1)
                    }
                } else {
                    Text("Signed in with GitHub")
                        .font(DSType.rowTitleSemibold)
                        .foregroundStyle(DSColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, DSSpacing.ml)
        .padding(.horizontal, DSSpacing.lg)
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
    }

    private var avatar: some View {
        ZStack {
            LinearGradient(
                colors: [DSColor.badgeKey, DSColor.badgeModel],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )

            if let account {
                // A monogram is decoration, not text: a fixed size keeps it inside its badge at every text size.
                Text(account.initials)
                    .font(.system(size: 19, weight: .bold))
                    .foregroundStyle(DSColor.badgeIconForeground)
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
        if let account {
            return "Signed in as \(account.name), \(account.login)"
        }
        return "Signed in with GitHub"
    }
}
