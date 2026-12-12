import SwiftUI

/// A chat being started, on its stack from the moment Send is pressed. As soon as the server has made the session,
/// the chat's own store opens its stream behind this screen. Once the first message is accepted and the store holds
/// the session and its first entries, the chat takes this screen's place without animation, so the person sees no
/// slide, no "Loading the chat" spinner and no blank transcript.
struct StartingChatHost: View {
    let app: AppModel
    let id: OperationID

    @Environment(Navigator.self) private var navigator
    @Environment(\.scenePhase) private var scenePhase
    /// The created chat's store, streaming while this screen is up.
    @State private var store: ConversationStore?
    /// Set when the chat took this screen's place: its own screen streams from the store from then on.
    @State private var handedOver = false

    var body: some View {
        Group {
            if let starting {
                StartingChatScreen(
                    starting: starting, live: store?.session, isWaitingForAnswer: app.newChat.isWaitingForAnswer,
                    back: navigator.back)
            } else {
                DSColor.background.ignoresSafeArea()
            }
        }
        .toolbarVisibility(.hidden, for: .tabBar)
        .onChange(of: starting?.session?.id, initial: true) { openStore() }
        .onChange(of: isReady, initial: true) { if isReady { handOver() } }
        // A stream slow to fill never holds the chat back for long: it shows its own state once it takes over.
        .task(id: starting?.isAccepted == true) {
            guard starting?.isAccepted == true else { return }
            try? await Task.sleep(for: StartingChat.handOverLimit)
            if !Task.isCancelled { handOver() }
        }
        .onChange(of: scenePhase) { _, phase in
            guard !handedOver else { return }
            if phase == .background { store?.stop() } else if phase == .active { store?.start() }
        }
        .onDisappear {
            // Left before the chat existed, or went back meanwhile: the outbox goes on, and the chat shows in the
            // list when it exists. Nothing streams for a screen that is gone.
            if !handedOver { store?.stop() }
            app.newChat.forget(starting: id)
        }
    }

    private var starting: StartingChat? {
        app.newChat.starting.flatMap { $0.id == id ? $0 : nil }
    }

    private var isReady: Bool {
        guard starting?.isAccepted == true, let store else { return false }
        return StartingChat.canHandOver(to: store)
    }

    private func openStore() {
        guard store == nil, let session = starting?.session else { return }
        let opened = app.chat(created: session).store
        if scenePhase != .background { opened?.start() }
        store = opened
    }

    private func handOver() {
        guard !handedOver, starting?.isAccepted == true, let session = starting?.session else { return }
        handedOver = true
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            if !navigator.handOver(starting: id, to: session.id) { handedOver = false }
        }
    }
}
