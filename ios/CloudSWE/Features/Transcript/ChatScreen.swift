import SwiftUI

/// The chat (09, 13 and their states): the floating header, the live transcript, and a dock above the bottom edge
/// holding the request cards, the notices and the composer.
///
/// The screen owns the header and the transcript. Three slots belong to other features: `composer` (which also
/// holds an edit of an earlier message: its text, its strip and its confirmation), `requests` (docked question and
/// secret cards) and `menu` (what "…" holds).
struct ChatScreen<Composer: View, Requests: View, Menu: View>: View {
    @Environment(Navigator.self) private var navigator

    let store: ConversationStore
    let service: any CloudService
    /// The message the composer is editing, if any: what comes after it is dimmed.
    let editing: EntryID?
    /// Starts an edit of a user message in the composer, given the message and its text.
    let beginEdit: (EntryID, String) -> Void
    /// Sends a message the normal way; used by Try again.
    let send: ChatSend
    /// Puts quoted text in the composer.
    let quote: (String) -> Void
    /// The time counters count to. The gallery fixes it.
    let clock: () -> Date
    let composer: Composer
    let requests: Requests
    let menu: Menu

    /// When this phone first saw each live tool call: the live layer carries no start time.
    @State private var liveStarts: [ToolCallID: Date] = [:]
    @State private var isAskingToCompact = false
    /// True while a Try again is on its way, so a second tap doesn't send the message twice.
    @State private var isRetrying = false
    @State private var isKeyboardUp = false
    /// The person is typing into a card in the dock; the composer gives it its room meanwhile.
    @State private var isTypingInDock = false
    /// Where the transcript is scrolled. It follows the newest message whenever the person's message lands, wherever
    /// they had scrolled to, as a messaging app does. Opening at the bottom is the scroll anchor's job.
    @State private var position = ScrollPosition()
    /// The chat has been put at its newest row once.
    @State private var hasOpened = false
    /// The images messages sent, fetched once each while the chat is open.
    @State private var images: ToolImageCache
    @State private var failure: String?

    init(
        store: ConversationStore, service: any CloudService, editing: EntryID?,
        beginEdit: @escaping (EntryID, String) -> Void, send: @escaping ChatSend,
        quote: @escaping (String) -> Void, clock: @escaping () -> Date = Date.init,
        @ViewBuilder composer: () -> Composer, @ViewBuilder requests: () -> Requests,
        @ViewBuilder menu: () -> Menu
    ) {
        self.store = store
        self.service = service
        self.editing = editing
        self.beginEdit = beginEdit
        self.send = send
        self.quote = quote
        self.clock = clock
        self.composer = composer()
        self.requests = requests()
        self.menu = menu()
        _images = State(initialValue: ToolImageCache(service: service, session: store.conversation.session))
    }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(DSColor.background.ignoresSafeArea())
            .safeAreaInset(edge: .top, spacing: 0) {
                ChatHeader(session: store.session, holdsUncertainTool: store.state.holdsUncertainTool) { menu }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { dock }
            .toolbar(.hidden, for: .navigationBar)
            .environment(\.openURL, OpenURLAction(handler: open))
            .modifier(ChatConnectionWatch(store: store))
            // Leaving the chat with the keyboard up (to the panel's Changes or Files) left it up over a composer that
            // no longer rode on it when the chat came back. The keyboard goes down when the chat is left instead.
            .onDisappear {
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
                isKeyboardUp = true
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                isKeyboardUp = false
            }
            .onChange(of: store.live.tools.map(\.id), initial: true) { _, ids in noteLiveTools(ids) }
            .alert("Couldn't do that", isPresented: failureShown) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(failure ?? "")
            }
    }

    // MARK: Transcript

    private var showsPlaceholder: Bool { store.session == nil && store.entries.isEmpty }

    @ViewBuilder private var content: some View {
        if showsPlaceholder {
            ChatPlaceholder(connection: store.connection, retry: reopen)
        } else {
            transcript
        }
    }

    private var rows: [TranscriptRow] {
        TranscriptLayout.rows(entries: store.entries, live: store.live, session: store.session, liveStarts: liveStarts)
    }

    private var transcript: some View {
        let rows = rows
        let dimmedAfter = editing.flatMap { target in rows.firstIndex { $0.entry == target } }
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
        .scrollPosition($position)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: [.top, .bottom])
        // The anchor alone opened a long chat past its end at large text sizes, blank until scrolled: the lazy stack
        // guesses the height of rows it hasn't drawn. Scrolling to the newest row by its ID makes it draw that row.
        .onChange(of: rows.last?.id, initial: true) { _, last in
            guard !hasOpened, let last else { return }
            hasOpened = true
            position.scrollTo(id: last, anchor: .bottom)
        }
        // A message sent while scrolled up into older work landed out of sight, so the send looked lost. The first
        // message the chat loads is skipped: it opens at the bottom already.
        .onChange(of: TranscriptLayout.newestOwnMessage(in: store.entries)) { old, _ in
            guard old != nil, let last = rows.last?.id else { return }
            withAnimation { position.scrollTo(id: last, anchor: .bottom) }
        }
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
                .onPreferenceChange(DockTypingKey.self) { isTypingInDock = $0 }
            // The placeholder says it when nothing is on screen yet. With the transcript up it stays, but nothing new
            // reaches it: say so here rather than freeze without a word.
            if case .refused(let message) = store.connection, !showsPlaceholder {
                DockFailureBanner(message: message, retry: reopen)
            }
            if let session = store.session {
                if session.compactionFailure != nil && session.compaction == nil && editing == nil {
                    DockFailureBanner(
                        message: "Couldn't summarise this chat. It may stop when it runs out of room.",
                        isRetrying: isAskingToCompact, retry: compact)
                }
                if editing == nil, !hidesTodos(session), let strip = TodoProgress(session.todos) {
                    DSTodoStrip(
                        activeTitle: strip.title, progressText: strip.text, progressFraction: strip.fraction
                    ) {
                        navigator.present(.todos(session.id))
                    }
                }
            }
            if !isTypingInDock {
                composer
            }
        }
        .padding(.horizontal, DSSpacing.dockMargin)
        .padding(.bottom, DSSpacing.xs)
    }

    /// With the keyboard up and a waiting message's strip over the composer, the dock is too tall for the to-do strip
    /// as well: it covered the transcript. It comes back when the keyboard goes; the panel lists the to-dos meanwhile.
    private func hidesTodos(_ session: Session) -> Bool {
        isKeyboardUp && session.pending.contains { $0.status.known != .running }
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
            openWorkLog: { turn in if let session { navigator.open(.workLog(session, turn: turn)) } },
            openCommand: { entry in if let session { navigator.open(.commandOutput(session, entry)) } },
            edit: isIdle ? beginEdit : nil,
            quote: quote,
            retry: retry,
            updateKey: { navigator.open(.apiKey) },
            newChat: { navigator.present(.newChat) },
            image: { [images] ref in try await images.image(ref) })
    }

    /// "Try again" on a failed run sends the person's message that started it again, as a new message, or "Try
    /// again." when the server's text started it (`TranscriptLayout.retryMessage(in:)`).
    private func retry() {
        guard !isRetrying else { return }
        let message = TranscriptLayout.retryMessage(in: store.entries) ?? RetryMessage(text: "Try again.", images: [])
        isRetrying = true
        run {
            defer { isRetrying = false }
            try await send(message, store.conversation)
        }
    }

    /// Opens the stream again after a refusal.
    private func reopen() {
        store.stop()
        store.start()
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
        switch ChatLink(url, paths: WorkspacePaths(session: store.session)) {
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

    private var failureShown: Binding<Bool> {
        Binding(
            get: { failure != nil },
            set: { shown in if !shown { failure = nil } })
    }
}

/// The to-do strip's words: the task in progress (or next), its place in the list, and how much is done.
/// True while the person types into a card in the chat's dock: a question's own answer or note, a secret's value or a
/// host. The chat hides its composer meanwhile. With the keyboard up the card needs that room: without it, the hosts a
/// secret goes to scrolled out of sight while its value was typed.
struct DockTypingKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}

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
