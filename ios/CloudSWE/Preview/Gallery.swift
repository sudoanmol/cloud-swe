import SwiftUI

/// One screen in one state, built on sample data with no network. The debug launch arguments
/// `-screen <screen> -state <state> -theme latte|mocha` open it directly, so a screenshot needs one launch.
struct GalleryEntry: Identifiable {
    /// Lowercase, no spaces: `chats`, `chat-running`, `session-panel`.
    let screen: String
    /// `default`, or the state's name: `archived`, `empty`, `offline`.
    let state: String
    /// The artboard this entry matches, without its theme: `04d Chats archived`.
    let artboard: String
    let content: @MainActor () -> AnyView

    init<Content: View>(
        _ screen: String, state: String = "default", artboard: String, @ViewBuilder content: @escaping @MainActor () -> Content
    ) {
        self.screen = screen
        self.state = state
        self.artboard = artboard
        self.content = { AnyView(content()) }
    }

    var id: String { "\(screen)/\(state)" }
}

/// Every gallery entry. Each feature fills in its own list in its own folder (`Features/Chats/ChatsGallery.swift`),
/// so two features never edit the same file.
enum GalleryCatalog {
    static var all: [GalleryEntry] {
        designSystem + auth + inbox + chats + settings + newChat + transcript + composer + requests + workLog
            + chatMenu + sessionPanel + changes + files + codeViewer
    }

    static func entry(screen: String, state: String) -> GalleryEntry? {
        all.first { $0.screen == screen && $0.state == state }
    }
}

#if DEBUG
/// What the app shows when launched with `-screen`. An unknown screen, or `-screen gallery`, lists every entry.
struct GalleryHost: View {
    let options: LaunchOptions

    var body: some View {
        if let screen = options.screen, let entry = GalleryCatalog.entry(screen: screen, state: options.state) {
            entry.content()
        } else {
            GalleryIndex()
        }
    }
}

private struct GalleryIndex: View {
    var body: some View {
        NavigationStack {
            List(GalleryCatalog.all) { entry in
                NavigationLink {
                    entry.content().navigationBarBackButtonHidden()
                } label: {
                    VStack(alignment: .leading) {
                        Text(entry.artboard)
                        Text("-screen \(entry.screen) -state \(entry.state)")
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .navigationTitle("Gallery")
        }
    }
}
#endif
