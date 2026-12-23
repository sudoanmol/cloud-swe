#if DEBUG
import SwiftUI

/// One screen in one state, built on sample data with no network. The debug launch arguments
/// `-screen <screen> -state <state> -theme latte|mocha` open it directly, so a screenshot needs one launch.
struct GalleryEntry: Identifiable {
    /// Lowercase, no spaces: `chats`, `chat-running`, `session-panel`.
    let screen: String
    /// `default`, or the state's name: `archived`, `empty`, `offline`.
    let state: String
    let content: @MainActor () -> AnyView

    init<Content: View>(
        _ screen: String, state: String = "default", @ViewBuilder content: @escaping @MainActor () -> Content
    ) {
        self.screen = screen
        self.state = state
        self.content = { AnyView(content()) }
    }

    /// The entry's name in the gallery's list.
    var id: String { "\(screen)/\(state)" }
}

/// Every gallery entry. Each feature fills in its own list in its own folder (`Features/ChatList/ChatsGallery.swift`),
/// so two features never edit the same file.
enum GalleryCatalog {
    static var all: [GalleryEntry] {
        auth + inbox + chats + settings + newChat + transcript + composer + requests + toolDetail + sessionPanel
            + backgroundCommands + changes + files
    }

    static func entry(screen: String, state: String) -> GalleryEntry? {
        all.first { $0.screen == screen && $0.state == state }
    }
}

/// What the app shows when launched with `-screen`. An unknown screen, or `-screen gallery`, lists every entry.
struct GalleryHost: View {
    var body: some View {
        let options = LaunchOptions.current
        if let screen = options.screen, let entry = GalleryCatalog.entry(screen: screen, state: options.state) {
            entry.content()
        } else {
            GalleryIndex()
        }
    }
}

/// A screen pushed one level into a navigation stack, so its bar has the back button as in the app.
struct PushedSample<Screen: View>: View {
    @ViewBuilder let screen: Screen
    @State private var isPushed = true

    var body: some View {
        NavigationStack {
            DSColor.background
                .ignoresSafeArea()
                .navigationDestination(isPresented: $isPushed) { screen }
        }
    }
}

/// A sheet over a plain background.
struct SheetSample<Sheet: View>: View {
    @ViewBuilder let sheet: Sheet

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) { sheet }
    }
}

/// A screen shown once `prepare` has run, for a state that takes a read or two to reach.
struct PreparedSample<Screen: View>: View {
    let prepare: () async -> Void
    @ViewBuilder let screen: Screen
    @State private var isReady = false

    var body: some View {
        if isReady {
            screen
        } else {
            DSColor.background
                .ignoresSafeArea()
                .task {
                    await prepare()
                    isReady = true
                }
        }
    }
}

private struct GalleryIndex: View {
    var body: some View {
        NavigationStack {
            List(GalleryCatalog.all) { entry in
                NavigationLink(entry.id) {
                    entry.content().navigationBarBackButtonHidden()
                }
            }
            .navigationTitle("Gallery")
        }
    }
}
#endif
