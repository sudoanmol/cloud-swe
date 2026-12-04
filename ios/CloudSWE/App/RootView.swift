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
