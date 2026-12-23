import Network
import SwiftUI

/// Keeps an open chat's stream right across the app's life. While the chat is on screen:
///
/// - In the background the stream is closed. iOS suspends the app within seconds and its connection dies without a
///   word, so the server would keep writing to a dead socket and the app would wait out the 30-second silence rule
///   when it comes back. Closing it frees the server's subscriber and costs nothing: nothing reads it meanwhile.
/// - Back in the foreground it opens again at once, resuming from the last event (`Last-Event-ID`, rule 8), or from a
///   snapshot when an uncertain tool entry is held (rule 6).
/// - When the network changes (Wi-Fi to cellular, or back after none) it reconnects at once instead of waiting for the
///   old connection to fail or go silent, or for a backoff to run out.
struct ChatConnectionWatch: ViewModifier {
    let store: ConversationStore

    @Environment(\.scenePhase) private var scenePhase
    @State private var isOnScreen = false

    func body(content: Content) -> some View {
        content
            .onAppear {
                isOnScreen = true
                if scenePhase != .background { store.start() }
            }
            .onDisappear {
                isOnScreen = false
                store.stop()
            }
            .onChange(of: scenePhase) { _, phase in
                guard isOnScreen else { return }
                switch phase {
                case .background:
                    store.stop()
                case .active:
                    store.start()
                    store.foregrounded()
                default:
                    break
                }
            }
            .task { await watchNetwork() }
    }

    private func watchNetwork() async {
        var last: NetworkRoute?
        for await path in NWPathMonitor() {
            let route = NetworkRoute(path)
            if let last, route.callsForReconnect(after: last), isOnScreen { store.reconnect() }
            last = route
        }
    }
}

/// What a connection depends on in a network path: whether there is one, and over which kinds of interface.
nonisolated struct NetworkRoute: Hashable, Sendable {
    var isUp: Bool
    var interfaces: Set<NWInterface.InterfaceType>

    /// The network came back, or moved to another interface: a connection opened on the old one is likely dead.
    func callsForReconnect(after previous: NetworkRoute) -> Bool {
        isUp && (!previous.isUp || interfaces != previous.interfaces)
    }
}

nonisolated extension NetworkRoute {
    init(_ path: NWPath) {
        let kinds: [NWInterface.InterfaceType] = [.wifi, .cellular, .wiredEthernet, .other]
        self.init(isUp: path.status == .satisfied, interfaces: Set(kinds.filter(path.usesInterfaceType)))
    }
}

extension ConversationStore {
    /// Nothing to show yet: `ChatPlaceholder` says why.
    var isBlank: Bool { session == nil && entries.isEmpty }

    /// Opens the stream again after a refusal.
    func reopen() {
        stop()
        start()
    }

    /// What the composer needs to know of the chat.
    var composerContext: ComposerContext {
        session.map(ComposerContext.init(session:)) ?? ComposerContext(conversation: conversation)
    }
}

/// Before the first event: a spinner, or why the stream isn't coming.
struct ChatPlaceholder: View {
    let connection: ConversationStore.Connection
    let retry: () -> Void

    var body: some View {
        switch connection {
        case .reconnecting:
            DSEmptyStateView(
                systemImage: "wifi.exclamationmark", title: "Can't reach the server",
                actionTitle: "Try again", action: retry)
        case .signedOut:
            DSEmptyStateView(
                systemImage: "person.crop.circle.badge.exclamationmark", title: "You're signed out",
                message: "Sign in again to see this chat.")
        case .refused(let message):
            DSEmptyStateView(
                systemImage: "exclamationmark.bubble", title: "Couldn't open the chat", message: message,
                actionTitle: "Try again", action: retry)
        case .idle, .connecting, .live:
            ProgressView()
                .accessibilityLabel("Loading the chat")
        }
    }
}
