import SwiftUI

/// One chat, from its conversation being looked up to its screen.
struct ChatHost: View {
    let app: AppModel
    @Bindable var chat: ChatModel
    /// The time counters count to. The gallery fixes it.
    var clock: () -> Date = Date.init

    var body: some View {
        Group {
            if let store = chat.store {
                screen(store)
            } else {
                opening
            }
        }
        .renameAlert($chat.renaming, actions: ChatActions(store: app.sessions, navigator: app.navigator))
        .task { await chat.open() }
    }

    private func screen(_ store: ConversationStore) -> some View {
        ChatScreen(app: app, chat: chat, store: store, clock: clock)
            // The server's session now says what was picked, or something else changed it: stop showing the pick.
            .onChange(of: store.session?.model) { chat.pickedModel = nil }
            // What the person watches here is read, up to the newest message, so the list doesn't call it unread
            // after. The store only streams while the chat is on screen, so nothing is marked read behind their back.
            .onChange(of: store.session?.updatedAt, initial: true) {
                if let session = store.session { app.readState.markRead(session.id, updatedAt: session.updatedAt) }
            }
    }

    /// Until the chat's conversation is known: a spinner, or why it couldn't be opened.
    private var opening: some View {
        ChatPlaceholder(connection: chat.failure.map { .refused($0) } ?? .connecting) {
            Task { await chat.open() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DSColor.background.ignoresSafeArea())
        .safeAreaInset(edge: .top, spacing: 0) {
            HStack {
                DSGlassCircleButton(icon: .back, action: app.navigator.back)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
        .toolbar(.hidden, for: .navigationBar)
    }
}
