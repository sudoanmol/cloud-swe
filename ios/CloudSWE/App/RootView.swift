import SwiftUI

/// The app's first view: the screen gallery when a debug launch asks for one, the sign-in screen while signed out,
/// otherwise the app.
struct RootView: View {
    let options: LaunchOptions

    @AppStorage(SettingsAppearance.storageKey) private var appearance = SettingsAppearance.defaultValue

    var body: some View {
        content.preferredColorScheme(options.theme ?? chosenScheme)
    }

    @ViewBuilder private var content: some View {
        #if DEBUG
        if options.screen != nil {
            GalleryHost(options: options)
                .environment(Navigator())
        } else if options.usesSampleData {
            SampleApp()
        } else {
            LiveApp(server: options.server)
        }
        #else
        LiveApp(server: options.server)
        #endif
    }

    /// The theme picked in Settings. Nil follows the system.
    private var chosenScheme: ColorScheme? {
        switch SettingsAppearance(rawValue: appearance) {
        case .light: .light
        case .dark: .dark
        case .system, nil: nil
        }
    }
}

/// The app on the real server: sign-in, then the shell with everything one sign-in shares.
private struct LiveApp: View {
    @State private var signIn: SignIn
    @State private var app: AppModel?
    @State private var connection = ConnectionMonitor()

    @Environment(\.scenePhase) private var scenePhase

    init(server: URL) {
        _signIn = State(initialValue: SignIn(server: server))
    }

    var body: some View {
        Group {
            if let app {
                AppShell(app: app)
            } else if signIn.isSignedIn {
                DSColor.background.ignoresSafeArea()
            } else {
                SignInScreen(auth: signIn)
            }
        }
        .onChange(of: signIn.isSignedIn, initial: true) { _, signedIn in
            app = signedIn ? AppModel(auth: signIn, service: signIn.client) : nil
        }
        // Coming back to the app shows the chats as they are now (nothing polls while it is in front).
        .onChange(of: scenePhase) { _, phase in
            guard phase == .active, let app else { return }
            Task { await app.becameActive() }
        }
        // Coming back from a chat shows the run state it ended on, without waiting for the tab's own refresh.
        .onChange(of: app?.navigator.isInChat ?? false) { wasInChat, isInChat in
            guard wasInChat, !isInChat, let app else { return }
            Task { await app.sessions.refreshLoaded(ifOlderThan: 1) }
        }
        // A list that failed for want of a connection loads again by itself when one is back.
        .task { connection.start() }
        .onChange(of: connection.isOnline) { _, isOnline in
            guard isOnline, let app else { return }
            Task { await app.connectionRestored() }
        }
    }
}

#if DEBUG
/// The whole app on sample data, with no network and no sign-in: `-sample 1`. For walking the screens by hand.
private struct SampleApp: View {
    @State private var app = AppModel(
        auth: SampleAuth(), service: SampleService(.chats),
        outboxDirectory: FileManager.default.temporaryDirectory.appending(path: "sample-outbox-\(UUID().uuidString)"))

    var body: some View {
        AppShell(app: app)
    }
}

@Observable
private final class SampleAuth: Authenticating {
    private(set) var isSignedIn = true

    func signIn() async throws {
        isSignedIn = true
    }

    func signOut() {
        isSignedIn = false
    }
}
#endif

private extension Navigator {
    /// Some tab has a chat open.
    var isInChat: Bool {
        paths.values.contains { path in path.contains { if case .chat = $0 { true } else { false } } }
    }
}
