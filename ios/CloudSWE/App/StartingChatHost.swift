import SwiftUI

/// A chat being started, on its stack from the moment Send is pressed. As soon as the server has made the session,
/// the chat's own store opens its stream behind this screen. Once the first message is accepted and the store holds
/// the session and its first entries, the chat takes this screen's place without animation, so the person sees no
/// slide, no "Loading the chat" spinner and no blank transcript.
struct StartingChatHost: View {
    let app: AppModel
    let id: OperationID

    private enum Phase {
        /// Waiting for session creation.
        case creating
        /// The created chat's store is streaming while this screen is still up.
        case warming(ConversationStore)
        /// Handed over to `ChatHost`, which owns streaming from here on.
        case handedOver(ConversationStore)

        var store: ConversationStore? {
            switch self {
            case .creating: nil
            case .warming(let store), .handedOver(let store): store
            }
        }
    }

    @Environment(Navigator.self) private var navigator
    @Environment(\.scenePhase) private var scenePhase
    @State private var phase: Phase = .creating

    var body: some View {
        Group {
            if let starting {
                StartingChatScreen(
                    starting: starting, live: phase.store?.session, isWaitingForAnswer: app.newChat.isWaitingForAnswer,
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
        .onChange(of: scenePhase) { _, scene in
            guard case .warming(let store) = phase else { return }
            if scene == .background { store.stop() } else if scene == .active { store.start() }
        }
        .onDisappear {
            // Left before the chat existed, or went back meanwhile: the outbox goes on, and the chat shows in the
            // list when it exists. Nothing streams for a screen that is gone.
            if case .warming(let store) = phase { store.stop() }
            app.newChat.forget(starting: id)
        }
    }

    private var starting: StartingChat? {
        app.newChat.starting.flatMap { $0.id == id ? $0 : nil }
    }

    private var isReady: Bool {
        guard starting?.isAccepted == true, case .warming(let store) = phase else { return false }
        return StartingChat.canHandOver(to: store)
    }

    private func openStore() {
        guard case .creating = phase, let session = starting?.session,
            let opened = app.chat(created: session).store
        else { return }
        if scenePhase != .background { opened.start() }
        phase = .warming(opened)
    }

    private func handOver() {
        guard case .warming(let store) = phase, starting?.isAccepted == true, let session = starting?.session else {
            return
        }
        phase = .handedOver(store)
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            if !navigator.handOver(starting: id, to: session.id) { phase = .warming(store) }
        }
    }
}
