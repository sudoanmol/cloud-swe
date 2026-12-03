import SwiftUI

/// The chat (09, 13 and their states): the floating header, the live transcript, and a dock above the bottom edge
/// holding the request cards, the notices and the composer.
///
/// The screen owns the header and the transcript. Three slots belong to other features: `composer` (given the
/// `MessageEditor`, so it can show an edit's text and send it through `requestSend()`), `requests` (docked question
/// and secret cards) and `menu` (what "…" holds).
struct ChatScreen<Composer: View, Requests: View, Menu: View>: View {
    @Environment(Navigator.self) private var navigator

    let store: ConversationStore
    let outbox: Outbox
    let service: any CloudService
    let editor: MessageEditor
    /// Sends a message the normal way; used after an edit's rewind and by Try again.
    let send: ChatSend
    /// Puts quoted text in the composer.
    let quote: (String) -> Void
    /// The time counters count to. The gallery fixes it.
    let clock: () -> Date
    let composer: (MessageEditor) -> Composer
    let requests: Requests
    let menu: Menu

    /// When this phone first saw each live tool call: the live layer carries no start time.
    @State private var liveStarts: [ToolCallID: Date] = [:]
    @State private var isAskingToCompact = false
    @State private var failure: String?

    init(
        store: ConversationStore, outbox: Outbox, service: any CloudService, editor: MessageEditor,
        send: @escaping ChatSend, quote: @escaping (String) -> Void, clock: @escaping () -> Date = Date.init,
        @ViewBuilder composer: @escaping (MessageEditor) -> Composer, @ViewBuilder requests: () -> Requests,
        @ViewBuilder menu: () -> Menu
    ) {
        self.store = store
        self.outbox = outbox
        self.service = service
        self.editor = editor
        self.send = send
        self.quote = quote
        self.clock = clock
        self.composer = composer
        self.requests = requests()
        self.menu = menu()
    }

    var body: some View {
        @Bindable var editor = editor
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(DSColor.background.ignoresSafeArea())
            .safeAreaInset(edge: .top, spacing: 0) {
                ChatHeader(session: store.session, holdsUncertainTool: store.state.holdsUncertainTool) { menu }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { dock }
            .toolbar(.hidden, for: .navigationBar)
            .environment(\.openURL, OpenURLAction(handler: open))
            .onAppear { store.start() }
            .onDisappear { store.stop() }
            .onChange(of: store.live.tools.map(\.id), initial: true) { _, ids in noteLiveTools(ids) }
            .alert("Remove what came after?", isPresented: $editor.isConfirming) {
                Button("Remove and send", role: .destructive) {
                    Task { await editor.commit(store: store, outbox: outbox, send: send) }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(confirmMessage)
            }
            .alert("Couldn't do that", isPresented: failureShown) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(failure ?? editor.failure ?? "")
            }
    }

    // MARK: Transcript

    @ViewBuilder private var content: some View {
        if store.session == nil && store.entries.isEmpty {
            ChatPlaceholder(connection: store.connection) {
                store.stop()
                store.start()
            }
        } else {
            transcript
        }
    }

    private var rows: [TranscriptRow] {
        TranscriptLayout.rows(entries: store.entries, live: store.live, session: store.session, liveStarts: liveStarts)
    }

    private var transcript: some View {
        let rows = rows
        let dimmedAfter = editor.target.flatMap { target in rows.firstIndex { $0.entry == target } }
        let actions = actions
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if store.canLoadOlder || store.isLoadingOlder {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .padding(.bottom, DSSpacing.ml)
                        .task(id: store.entries.first?.id) { await store.loadOlder() }
                }
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    TranscriptRowView(row: row, clock: clock, actions: actions)
                        .padding(.top, index == 0 ? 0 : Self.gap(before: row, after: rows[index - 1]))
                        .opacity(dimmedAfter.map { index > $0 } == true ? 0.4 : 1)
                }
            }
            .padding(.horizontal, DSSpacing.contentMargin)
            .padding(.top, 18)
            .padding(.bottom, DSSpacing.lg)
        }
        .defaultScrollAnchor(.bottom)
        .defaultScrollAnchor(.top, for: .alignment)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: [.top, .bottom])
    }

    /// The board's rhythm: 14 between items, 8 between steps of one model answer, 12 above the status line.
    static func gap(before row: TranscriptRow, after previous: TranscriptRow) -> CGFloat {
        if row.isToolLine && previous.isToolLine && row.group == previous.group { return DSSpacing.sm }
        if case .status = row.content, previous.isToolLine { return DSSpacing.md }
        return DSSpacing.ml
    }

    // MARK: Dock

    private var dock: some View {
        VStack(spacing: DSSpacing.sm) {
            requests
            if let session = store.session {
                if session.compactionFailure != nil && session.compaction == nil && !editor.isEditing {
                    CompactionFailureBanner(isRetrying: isAskingToCompact, retry: compact)
                }
                if editor.isEditing {
                    DSComposerBannerStrip(
                        kicker: "Editing an earlier message",
                        message: "Sending removes everything after it. Files stay as they are.",
                        leadingSystemImage: "pencil", onDismiss: editor.cancel)
                } else if let strip = TodoProgress(session.todos) {
                    DSTodoStrip(
                        activeTitle: strip.title, progressText: strip.text, progressFraction: strip.fraction
                    ) {
                        navigator.present(.todos(session.id))
                    }
                }
            }
            composer(editor)
        }
        .padding(.horizontal, DSSpacing.dockMargin)
        .padding(.bottom, DSSpacing.xs)
    }

    // MARK: Actions

    /// Edit is offered only while nothing runs, waits or summarises.
    private var isIdle: Bool {
        guard let session = store.session else { return false }
        return !TranscriptLayout.isActive(session: session, live: store.live) && session.compaction == nil
            && session.pending.isEmpty
    }

    private var actions: TranscriptActions {
        let session = store.session?.id
        return TranscriptActions(
            openWorkLog: { if let session { navigator.open(.workLog(session)) } },
            openCommand: { entry in if let session { navigator.open(.commandOutput(session, entry)) } },
            edit: isIdle ? { entry, text in editor.begin(entry, text: text) } : nil,
            quote: quote,
            retry: { run { try await send("Try again.", store.conversation) } },
            updateKey: { navigator.open(.apiKey) },
            newChat: { navigator.present(.newChat) })
    }

    private func compact() {
        isAskingToCompact = true
        run {
            defer { isAskingToCompact = false }
            try await service.compact(CompactRequest(), in: store.conversation)
        }
    }

    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        Task {
            do { try await work() } catch is CancellationError {} catch { failure = ChatErrorText.message(for: error) }
        }
    }

    private func open(_ url: URL) -> OpenURLAction.Result {
        let repo = store.session.flatMap { $0.repos.first(where: \.base) ?? $0.repos.first }
        switch ChatLink(url, repoPath: repo?.path) {
        case .file(let path, let line):
            guard let session = store.session else { return .discarded }
            navigator.open(.fileView(session.id, path: path, line: line))
            return .handled
        case .web, nil:
            return .systemAction
        }
    }

    private func noteLiveTools(_ ids: [ToolCallID]) {
        let now = clock()
        var starts = liveStarts.filter { ids.contains($0.key) }
        for id in ids where starts[id] == nil { starts[id] = now }
        if starts != liveStarts { liveStarts = starts }
    }

    private var confirmMessage: String {
        guard let target = editor.target, let index = store.entries.firstIndex(where: { $0.id == target }) else {
            return "Everything after this message is removed from the chat for good. Files stay as they are."
        }
        let count = store.entries[(index + 1)...].count { if case .message = $0.body { true } else { false } }
        let messages = count == 1 ? "The message after this one is" : "The \(count) messages after this one are"
        return "\(messages) removed from the chat for good. Files the agent changed stay as they are."
    }

    private var failureShown: Binding<Bool> {
        Binding(
            get: { failure != nil || editor.failure != nil },
            set: { shown in
                if !shown {
                    failure = nil
                    editor.failure = nil
                }
            })
    }
}

/// The to-do strip's words: the task in progress (or next), its place in the list, and how much is done.
nonisolated struct TodoProgress: Hashable, Sendable {
    let title: String
    let text: String
    let fraction: Double

    /// Nil when there is nothing left to do.
    init?(_ todos: [Todo]) {
        let current = todos.firstIndex { $0.status.known == .inProgress }
            ?? todos.firstIndex { $0.status.known != .completed }
        guard let current else { return nil }
        title = todos[current].subject
        text = "\(current + 1) of \(todos.count)"
        fraction = Double(todos.count { $0.status.known == .completed }) / Double(todos.count)
    }
}

/// Before the first event: a spinner, or why the stream isn't coming.
private struct ChatPlaceholder: View {
    let connection: ConversationStore.Connection
    let retry: () -> Void

    var body: some View {
        switch connection {
        case .reconnecting:
            DSEmptyStateView(
                systemImage: "wifi.exclamationmark", title: "Can't reach the server",
                message: "The chat loads once the connection is back.", actionTitle: "Try again", action: retry)
        case .signedOut:
            DSEmptyStateView(
                systemImage: "person.crop.circle.badge.exclamationmark", title: "You're signed out",
                message: "Sign in again to see this chat.")
        case .idle, .connecting, .live:
            ProgressView()
                .accessibilityLabel("Loading the chat")
        }
    }
}
