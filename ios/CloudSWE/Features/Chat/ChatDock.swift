import SwiftUI

/// What floats over the chat's bottom edge: the agent's requests, what the chat can't do and the composer. A
/// view of its own, so a streamed word redraws the transcript and not the composer.
struct ChatDock: View {
    let app: AppModel
    let chat: ChatModel
    let store: ConversationStore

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
            if !isTypingInCard {
                ComposerView(
                    model: chat.composer, context: store.composerContext, modelName: chat.modelName,
                    modelEffort: chat.modelEffort)
            }
        }
        .padding(.horizontal, DSSpacing.dockMargin)
        .padding(.bottom, DSSpacing.sm)
    }
}

/// True while the person types into a card in the chat's dock: a question's own answer or note, or a secret's value.
/// With the keyboard up the card needs the composer's room: without it, the hosts a secret goes to scrolled out of
/// sight while its value was typed.
struct DockTypingKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

/// The stream was refused after the transcript was on screen: says so above the composer, with a way to ask again.
private struct DockFailureBanner: View {
    let message: String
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
