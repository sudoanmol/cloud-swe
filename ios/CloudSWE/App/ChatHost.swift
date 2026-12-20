import SwiftUI

/// One chat on screen: the transcript with the composer, the request cards and the "…" menu in its three slots.
struct ChatHost: View {
    let app: AppModel
    let chat: ChatModel

    @Environment(Navigator.self) private var navigator

    var body: some View {
        Group {
            switch chat.state {
            case .open(let store):
                screen(store)
            case .opening:
                ChatOpening(phase: .loading, back: navigator.back) {
                    Task { await chat.open() }
                }
            case .failed(let message):
                ChatOpening(phase: .failed(message), back: navigator.back) {
                    Task { await chat.open() }
                }
            }
        }
        .toolbarVisibility(.hidden, for: .tabBar)
        .chatMenuAlerts(chat.menu)
        .task { await chat.open() }
    }

    private func screen(_ store: ConversationStore) -> some View {
        let composer = chat.composer
        let context = store.session.map(ComposerContext.init(session:)) ?? ComposerContext(conversation: store.conversation)
        return ChatScreen(
            store: store, service: app.service, editing: composer.edit?.entry,
            beginEdit: { entry, text in composer.beginEditing(entry, text: text, in: store) },
            send: { message, conversation in
                // After a failed run the chat is idle, so the message starts a run; a busy chat says so.
                _ = try await app.outbox.send(
                    SubmitMessageRequest(
                        operationId: .random(), mode: .reject, text: message.text,
                        attachments: message.images.isEmpty ? nil : message.images),
                    to: conversation)
            },
            quote: { composer.quote($0) },
            steering: composer.steering(in: context),
            place: chat.place, remember: { chat.place = $0 },
            composer: {
                ComposerView(
                    model: composer, context: context, modelName: chat.modelName, modelEffort: chat.modelEffort)
            },
            requests: {
                if let session = store.session {
                    RequestsDock(
                        sessionID: session.id, questions: session.questions, secretRequests: session.secretRequests,
                        service: app.service)
                }
            },
            menu: {
                if let session = store.session { ChatMenuSlot(chat: chat, session: session, context: context) }
            }
        )
        .environment(\.listedChat, chat.listed)
        // The server's session now says what was picked, or something else changed it: stop showing the pick.
        .onChange(of: store.session?.model) { chat.pickedModel = nil }
        // What the person watches here is read, up to the newest message, so the list doesn't call it unread after.
        // The store only streams while the chat is on screen, so nothing is marked read behind the person's back.
        .onChange(of: store.session?.updatedAt, initial: true) {
            if let session = store.session { app.readState.markRead(session.id, updatedAt: session.updatedAt) }
        }
    }
}

/// The "…" menu. A view of its own: whether it offers Stop depends on the composer's draft, and read in the chat's
/// own body that made every keystroke redraw the chat and rebuild its transcript.
private struct ChatMenuSlot: View {
    let chat: ChatModel
    let session: Session
    let context: ComposerContext

    var body: some View {
        let composer = chat.composer
        ChatMenu(
            model: chat.menu, session: session, showsStop: composer.offersStopInMenu(in: context),
            stop: { composer.stop(in: context) })
    }
}

/// The chat before its conversation is known: a spinner, or why it couldn't be opened.
private struct ChatOpening: View {
    enum Phase {
        case loading
        case failed(String)
    }

    let phase: Phase
    let back: () -> Void
    let retry: () -> Void

    var body: some View {
        Group {
            switch phase {
            case .failed(let failure):
                DSEmptyStateView(
                    systemImage: "wifi.exclamationmark", title: "Couldn't open the chat", message: failure,
                    actionTitle: "Try again", action: retry)
            case .loading:
                ProgressView()
                    .accessibilityLabel("Loading the chat")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DSColor.background.ignoresSafeArea())
        .safeAreaInset(edge: .top, spacing: 0) {
            HStack {
                DSGlassCircleButton(.back, action: back)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
        .toolbar(.hidden, for: .navigationBar)
    }
}
