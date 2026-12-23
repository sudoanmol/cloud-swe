import Network
import SwiftUI

/// The app's first view: the screen gallery when a debug launch asks for one, the sign-in screen while signed out,
/// otherwise the app.
struct RootView: View {
    @AppStorage(SettingsAppearance.storageKey) private var appearance = SettingsAppearance.system

    var body: some View {
        content.preferredColorScheme(LaunchOptions.current.theme ?? appearance.colorScheme)
    }

    @ViewBuilder private var content: some View {
        #if DEBUG
        if LaunchOptions.current.screen != nil {
            GalleryHost()
                .environment(Navigator())
        } else if let sample = LaunchOptions.current.sample {
            SampleApp(sample)
        } else {
            LiveApp()
        }
        #else
        LiveApp()
        #endif
    }
}

/// The app on the real server: sign-in, then the shell with everything one sign-in shares.
private struct LiveApp: View {
    @State private var signIn = SignIn(server: LaunchOptions.current.server)
    @State private var app: AppModel?

    var body: some View {
        Group {
            if let app {
                AppShell(app: app)
            } else if signIn.isSignedIn {
                DSColor.background.ignoresSafeArea()
            } else {
                SignInScreen(
                    signIn: signIn.signIn,
                    notice: signIn.wasRefused ? "You were signed out. Sign in with GitHub again." : nil)
            }
        }
        .onChange(of: signIn.isSignedIn, initial: true) { _, signedIn in
            if signedIn {
                app = AppModel(service: signIn.client, kept: .onPhone, endSignIn: signIn.signOut)
            } else {
                // Signed out, by the person or by a refused token: the next sign-in may be another account. The ended
                // sign-in's own value is the one forgotten, so an answer still on its way to its stores keeps nothing.
                (app?.kept ?? .onPhone).forget()
                app = nil
            }
        }
        // A list that failed for want of a connection loads again by itself when one is back.
        .task {
            var wasOnline = true
            for await path in NWPathMonitor() {
                let isOnline = path.status == .satisfied
                if isOnline, !wasOnline, let app { Task { await app.connectionRestored() } }
                wasOnline = isOnline
            }
        }
    }
}

#if DEBUG
/// The whole app on sample data, with no network and no sign-in: `-sample 1`, or `-sample worst`. For walking the
/// screens by hand.
private struct SampleApp: View {
    @State private var app: AppModel

    init(_ account: LaunchOptions.SampleAccount) {
        let state: SampleState =
            switch account {
            case .chats: .chats
            case .worstCase: .worstCase
            case .stress: .stress
            }
        let service = SampleService(state)
        // A new chat takes about three seconds to start, then gets a reply, so the whole flow can be watched.
        service.actLikeTheServer()
        _app = State(initialValue: .sample(service))
    }

    var body: some View {
        AppShell(app: app)
    }
}
#endif
