import SwiftUI

/// A chat while it starts, drawn like the chat it becomes so nothing jumps when that takes over: the floating header
/// ("New chat", "Starting · cloud-swe"), the person's message, the transcript's "Starting the sandbox…" line, and the
/// composer, disabled until the chat exists. The title pill and "…" do nothing yet.
struct StartingChatScreen: View {
    let starting: StartingChat
    /// The created chat's session as its stream last told it, for the title as soon as the server has one.
    let live: Session?
    /// No answer yet: the outbox is trying again with the same operation ID.
    let isWaitingForAnswer: Bool
    let back: () -> Void
    /// Nothing is typed here: it only draws the box the chat will have.
    @State private var composer = ComposerModel(
        key: .newChat, drafts: ComposerDrafts(), target: .newChat(submit: { _ in }))

    var body: some View {
        transcript
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(DSColor.background.ignoresSafeArea())
            .safeAreaInset(edge: .top, spacing: 0) { header }
            .safeAreaInset(edge: .bottom, spacing: 0) { dock }
            .toolbar(.hidden, for: .navigationBar)
            .onAppear { AccessibilityNotification.Announcement("Starting the sandbox").post() }
    }

    // MARK: Header

    /// `ChatHeader`'s layout, with the starting chat's words in the pill.
    private var header: some View {
        GlassEffectContainer(spacing: DSSpacing.sm) {
            HStack(spacing: DSSpacing.sm) {
                DSGlassCircleButton(icon: .back, action: back)
                DSTitlePill(
                    title: starting.title(live: live), statusTone: .running, statusText: starting.statusLine,
                    action: nil)
                    .accessibilityHint("The chat is starting")
                DSGlassCircleButton(icon: .more, accessibilityLabel: "Chat actions", isDisabled: true) {}
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.xs)
    }

    // MARK: Transcript

    /// `ChatScreen`'s transcript, with its margins and rhythm.
    private var transcript: some View {
        let rows = starting.rows
        let actions = actions
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(rows) { row in
                    TranscriptRowView(row: row, clock: Date.init, actions: actions)
                        .padding(.top, row == rows[0] ? 0 : ChatScreen.gap(before: row, after: rows[0]))
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.vertical, DSSpacing.lg)
        }
        .defaultScrollAnchor(.bottom)
        .defaultScrollAnchor(.top, for: .alignment)
        .scrollEdgeEffectStyle(.soft, for: [.top, .bottom])
    }

    /// Copy and quote need a chat to act in; only the images load, from the phone itself.
    private var actions: TranscriptActions {
        let starting = starting
        return TranscriptActions(
            openTool: { _ in }, edit: nil, quote: { _ in }, retry: {}, updateKey: {},
            newChat: {}, image: { try await starting.image($0) })
    }

    // MARK: Dock

    private var dock: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            // Where the chat's composer says the same of a message that got no answer.
            if isWaitingForAnswer {
                Text("No answer from the server. Trying again.")
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusNeedsYouText)
                    .padding(.horizontal, DSSpacing.md)
            }
            ComposerView(
                model: composer, context: .newChat, modelName: starting.modelName,
                modelEffort: starting.modelEffort, placeholder: "Steer the agent…"
            )
            .disabled(true)
        }
        .padding(.horizontal, DSSpacing.dockMargin)
        .padding(.bottom, DSSpacing.sm)
    }
}
