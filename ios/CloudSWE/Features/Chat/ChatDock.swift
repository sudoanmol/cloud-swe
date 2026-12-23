import SwiftUI

/// What floats over the chat's bottom edge: the agent's requests, what the chat can't do, the to-dos and the
/// composer. A view of its own, so a streamed word redraws the transcript and not the composer.
struct ChatDock: View {
    let app: AppModel
    let chat: ChatModel
    let store: ConversationStore

    @State private var isKeyboardUp = false
    /// The person is typing into a request's card, which gets the composer's room meanwhile.
    @State private var isTypingInCard = false

    var body: some View {
        VStack(spacing: DSSpacing.sm) {
            if let session = store.session {
                RequestsDock(model: app.requests.model(for: session.id), session: session)
                    .onPreferenceChange(DockTypingKey.self) { isTypingInCard = $0 }
            }
            // The placeholder says it when nothing is on screen yet. With the transcript up it stays, but nothing new
            // reaches it: say so here rather than freeze without a word.
            if case .refused(let message) = store.connection, !store.isBlank {
                DockFailureBanner(message: message, retry: store.reopen)
            }
            if let session = store.session, chat.composer.edit == nil {
                if session.compactionFailure != nil && session.compaction == nil {
                    DockFailureBanner(
                        message: "Couldn't summarise this chat. It may stop when it runs out of room.",
                        isRetrying: chat.isCompacting
                    ) {
                        Task { await ChatActions(store: app.sessions, navigator: app.navigator).compact(chat) }
                    }
                }
                if !hidesTodos(session), let progress = TodoProgress(session.todos) {
                    TodoStrip(progress: progress) { app.navigator.open(.todos(session.id)) }
                }
            }
            if !isTypingInCard {
                ComposerView(
                    model: chat.composer, context: store.composerContext, modelName: chat.modelName,
                    modelEffort: chat.modelEffort)
            }
        }
        .padding(.horizontal, DSSpacing.dockMargin)
        .padding(.bottom, DSSpacing.sm)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            isKeyboardUp = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            isKeyboardUp = false
        }
    }

    /// With the keyboard up and a waiting message's strip over the composer, the dock is too tall for the to-do strip
    /// as well: it covered the transcript. It comes back when the keyboard goes; the panel lists the to-dos meanwhile.
    /// A steer has no strip: it waits in the transcript.
    private func hidesTodos(_ session: Session) -> Bool {
        isKeyboardUp && session.pending.contains { $0.status.known != .running && $0.mode.known != .steer }
    }
}

/// True while the person types into a card in the chat's dock: a question's own answer or note, or a secret's value.
/// With the keyboard up the card needs the composer's room: without it, the hosts a secret goes to scrolled out of
/// sight while its value was typed.
struct DockTypingKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

/// Something the chat can't do, docked above the composer, with a way to ask again: the newest compaction failed,
/// or the stream was refused after the transcript was on screen.
private struct DockFailureBanner: View {
    let message: String
    var isRetrying = false
    let retry: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: DSSpacing.md) {
            DSSymbol(name: "exclamationmark.triangle", size: 16, weight: .medium, tint: DSColor.statusNeedsYouText)
                .padding(.top, DSSpacing.lineGap)
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                Text(message)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                Button(action: retry) {
                    Text("Try again")
                        .font(DSType.detailStrong)
                        .foregroundStyle(DSColor.statusNeedsYouText)
                        .padding(.vertical, DSSpacing.md)
                        .contentShape(Rectangle())
                        .padding(.vertical, -DSSpacing.sm)
                }
                .buttonStyle(.plain)
                .disabled(isRetrying)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, DSSpacing.md)
        .padding(.horizontal, DSSpacing.lg)
        .background(DSColor.statusNeedsYouSoft, in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                .strokeBorder(DSColor.statusNeedsYouBorder, lineWidth: DSSize.hairline)
        }
    }
}
