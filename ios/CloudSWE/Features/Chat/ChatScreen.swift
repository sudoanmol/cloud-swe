import SwiftUI

/// The chat: the floating header, the live transcript, and the dock above the bottom edge.
struct ChatScreen: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let app: AppModel
    let chat: ChatModel
    let store: ConversationStore
    let clock: () -> Date

    /// True while a Try again is on its way, so a second tap doesn't send the message twice.
    @State private var isRetrying = false
    @State private var position = ScrollPosition()
    /// The transcript keeps its newest row in view, as a messaging app does. It opens following; scrolling up to read
    /// stops it, and scrolling back to the bottom or sending starts it again.
    @State private var isFollowing = true
    /// Scrolled well up from the newest row: an arrow over the dock goes back down.
    @State private var isFarFromNewest = false
    /// What the transcript's scroll is doing: following waits while the person scrolls.
    @State private var scrollPhase = ScrollPhase.idle
    /// The message the person just sent, held at the top while its reply is shorter than the screen.
    @State private var pin = TranscriptPin()
    @State private var heights = TranscriptHeights()
    /// The rows, kept from one pass to the next so a change builds only what changed.
    @State private var kept = TranscriptRows()
    @State private var followHook = FollowHook()
    /// The images messages sent, fetched once each while the chat is open.
    @State private var images: ToolImageCache
    /// Made once: a new one on every pass redrew every reply on each streamed word.
    @State private var openURL: OpenURLAction
    /// Where the rows sit and how far the transcript is scrolled, measured without redrawing.
    @State private var track = TranscriptScrollTrack()
    /// The spot the person left this chat at, until the transcript is back on it, and the tries left to get there.
    @State private var returning: TranscriptPlace.Anchor?
    @State private var returnTries = 4
    /// The newest row, while a blank transcript waits for its place (`showRowsIfBlank`).
    @State private var finding: String?
    /// The rows opened in place (a thought, a group of calls, a finished turn's work), kept while the chat is open.
    @State private var expanded: Set<String>
    /// Bumped to make the lazy stack lay its rows out again (`showRowsIfBlank`).
    @State private var layoutPass = 0

    init(app: AppModel, chat: ChatModel, store: ConversationStore, clock: @escaping () -> Date) {
        self.app = app
        self.chat = chat
        self.store = store
        self.clock = clock
        _images = State(initialValue: ToolImageCache(service: app.service, session: chat.id))
        _openURL = State(initialValue: OpenURLAction { [store, navigator = app.navigator] url in
            Self.open(url, in: store, navigator)
        })
        _expanded = State(initialValue: chat.place.expanded)
        _returning = State(initialValue: chat.place.anchor)
        _isFollowing = State(initialValue: chat.place.anchor == nil)
    }

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(DSColor.background.ignoresSafeArea())
            .safeAreaInset(edge: .top, spacing: 0) {
                ChatHeader(session: store.session, listed: chat.listed, holdsUncertainTool: store.holdsUncertainTool) {
                    if let session = store.session {
                        ChatMenu(
                            chat: chat, session: session,
                            actions: ChatActions(store: app.sessions, navigator: app.navigator))
                    }
                }
            }
            // A bar, not a plain inset: it insets the safe area the same way, and stretches the scroll view's soft
            // edge down under the dock, so text in the strip below the floating composer blurs instead of showing
            // sharp under the home indicator.
            .safeAreaBar(edge: .bottom, spacing: 0) {
                // A message sent while scrolled up into older work landed out of sight, so the send looked lost.
                ChatDock(app: app, chat: chat, store: store).environment(\.followLatest, followHook.call)
            }
            .toolbar(.hidden, for: .navigationBar)
            .environment(\.openURL, openURL)
            .modifier(ChatConnectionWatch(store: store))
            // Leaving the chat with the keyboard up (to the panel's Changes or Files) left it up over a composer that
            // no longer rode on it when the chat came back. The keyboard goes down when the chat is left instead.
            .onDisappear {
                Self.dismissKeyboard()
                followHook.follow = nil
            }
            .onAppear { followHook.follow = followLatest }
            // Code is one tap from a chat (a file link, a step's sheet). Its page starts loading once the chat has
            // settled, so the first file opens without the wait for a web view to start.
            .task {
                try? await Task.sleep(for: .seconds(2))
                if !Task.isCancelled { CodeViewerPool.shared.prepare() }
            }
    }

    // MARK: Transcript

    @ViewBuilder private var content: some View {
        if store.isBlank {
            ChatPlaceholder(connection: store.connection, retry: store.reopen)
        } else {
            transcript
        }
    }

    /// Asked for in the body and again by what follows the newest row: the same values give the kept rows back.
    private var rows: [TranscriptRow] {
        kept.rows(
            entries: store.entries, live: store.live, session: store.session,
            steers: chat.composer.steers(in: store.composerContext), expanded: expanded,
            streamed: store.streamed)
    }

    private var transcript: some View {
        let rows = rows
        // What comes after the message being edited goes when the edit is sent.
        let dimmedAfter = chat.composer.edit.flatMap { edit in rows.firstIndex { $0.entry == edit.entry } }
        let actions = actions
        let pinned = pin.row
        let rowsSpace = Self.rowsSpace
        return ScrollView {
            VStack(spacing: 0) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    // Replaced to make the stack lay out again: see `showRowsIfBlank`.
                    Color.clear.frame(height: 0).id(layoutPass).accessibilityHidden(true)
                    if store.canLoadOlder || store.isLoadingOlder {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.bottom, DSSpacing.md)
                            // Asked again once the connection is back: a page that failed to load while offline
                            // left this spinner turning for good.
                            .task(id: OlderPage(before: store.entries.first?.id, isLive: store.connection == .live)) {
                                await store.loadOlder()
                            }
                    }
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                        TranscriptRowView(row: row, clock: clock, actions: actions)
                            .equatable()
                            .padding(.top, index == 0 ? 0 : Self.gap(before: row, after: rows[index - 1]))
                            // The room under the last row belongs to the row, not to the stack: following scrolls
                            // the last row's bottom edge to the dock, and room outside the row was left behind it.
                            .padding(.bottom, row.id == rows.last?.id ? Self.endGap : 0)
                            .opacity(dimmedAfter.map { index > $0 } == true ? 0.4 : 1)
                            .onGeometryChange(for: CGFloat?.self) { proxy in
                                row.id == pinned ? proxy.frame(in: .named(rowsSpace)).minY : nil
                            } action: { top in
                                if let top { pin.top = top }
                            }
                            .onGeometryChange(for: ClosedRange<CGFloat>.self) { proxy in
                                let frame = proxy.frame(in: .named(rowsSpace))
                                return frame.minY...frame.maxY
                            } action: { frame in
                                track.frames[row.id] = frame
                                if returning?.row == row.id { settleReturn() }
                                if finding == row.id { settleFinding(at: frame) }
                                showRowsIfBlank()
                            }
                            .onDisappear { track.frames[row.id] = nil }
                    }
                }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.top, DSSpacing.lg)
                .coordinateSpace(.named(Self.rowsSpace))
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { heights.rows = $0 }

                PinRoom(pin: pin, heights: heights)
            }
            // A tap on the transcript puts the keyboard away, as a drag on it does.
            .background { KeyboardDismissOnTap() }
        }
        .defaultScrollAnchor(.bottom)
        .defaultScrollAnchor(.top, for: .alignment)
        // The end stays at the dock as the content grows only while following. Reading further up, or opening a
        // row, the content grows downwards from where the person is: without this the scroll view kept the end at
        // the dock by itself, and a row the person opened shot up from under their finger.
        .defaultScrollAnchor(isFollowing ? .bottom : .top, for: .sizeChanges)
        .scrollPosition($position)
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: [.top, .bottom])
        // Scrolling to the newest row by its ID, not to the bottom edge: the lazy stack guesses the height of rows it
        // hasn't drawn, and at large text sizes the edge was past the end, blank until scrolled. Once a row is placed
        // by ID it stays put as rows land around it, so a new last row, or rows growing above the status line during
        // a run, scroll to it again.
        .onChange(of: rows.last, initial: true) {
            if pin.settle(rows: rows, at: clock()) { isFollowing = true }
            if isFollowing { followNewest() } else { beginReturning() }
        }
        .onScrollGeometryChange(for: CGPoint.self, of: { CGPoint(x: $0.contentInsets.top, y: $0.contentOffset.y) }) {
            track.topInset = $1.x
            track.offset = $1.y
            settleReturn()
            showRowsIfBlank()
        }
        .onChange(of: isFollowing) { rememberPlace() }
        // The sent message's place is known now, and with it the room under it: it slides up to the top.
        .onChange(of: pin.top) { old, new in
            guard old == nil, new != nil, isFollowing else { return }
            withAnimation(reduceMotion ? nil : DSMotion.standard) { followNewest() }
        }
        // The container is the part of the scroll view that shows: the header, the dock and the keyboard are
        // already out of it.
        .onScrollGeometryChange(for: CGFloat.self, of: \.containerSize.height) { _, height in
            heights.visible = height
            // The keyboard or a taller composer took room from the bottom: the newest row stays above it.
            if isFollowing, scrollPhase == .idle { followNewest() }
        }
        .onScrollGeometryChange(for: CGFloat.self, of: \.contentSize.height) { _, _ in
            if isFollowing, scrollPhase == .idle { followNewest() }
            showRowsIfBlank()
        }
        .onScrollGeometryChange(for: Bool.self, of: { [heights] in $0.isFar(aboveRowsEnd: heights.rows) }) { _, far in
            isFarFromNewest = far
        }
        .overlay(alignment: .bottom) {
            ZStack {
                if isFarFromNewest {
                    DSGlassCircleButton(
                        icon: .init(systemName: "arrow.down", label: "Scroll to the newest message"),
                        action: jumpToNewest
                    )
                    .transition(.scale(scale: 0.8).combined(with: .opacity))
                }
            }
            .padding(.bottom, DSSpacing.sm)
            .animation(reduceMotion ? nil : DSMotion.snappy, value: isFarFromNewest)
        }
        .onScrollGeometryChange(for: Bool.self, of: \.isAtBottom) { _, atBottom in
            // Landing at the bottom without a drag, as when a finished turn folds up under the reader, follows again.
            // Not on the way back to where the person left the chat: it opens at its end for a moment first.
            if atBottom, scrollPhase == .idle, returning == nil { isFollowing = true }
        }
        .onScrollPhaseChange { old, new, context in
            scrollPhase = new
            // Only a scroll the person made decides whether to keep following, never one the transcript caused.
            if new == .interacting {
                isFollowing = false
                returning = nil
            }
            guard new == .idle else { return }
            if old == .interacting || old == .decelerating { isFollowing = context.geometry.isAtBottom }
            // A tap on the status bar scrolls to the top: reading from there, nothing pulls the person back down.
            if old == .animating, context.geometry.isAtTop, !context.geometry.isAtBottom { isFollowing = false }
            // Rows that landed while the transcript was moving were skipped: catch up with them now.
            if isFollowing { followNewest() }
            showRowsIfBlank()
            rememberPlace()
        }
    }

    private static var rowsSpace: String { "transcript-rows" }

    /// Between the last row and the dock, at rest at the end of the chat: about 6 mm, so the last line never sits
    /// against the composer.
    private static var endGap: CGFloat { DSSpacing.xxl + DSSpacing.lg }

    /// Keeps the newest row in view. While a message just sent has room under it, that means holding the message
    /// at the top: the newest row is on screen below it.
    private func followNewest() {
        if let pinned = pin.row, pin.room(rowsHeight: heights.rows, visibleHeight: heights.visible) > 0 {
            position.scrollTo(id: pinned, anchor: .top)
        } else if heights.rows > 0, heights.rows <= heights.visible {
            // Every row is on screen, as in a new chat. Putting the last row at the bottom would aim above the
            // top, and the scroll view obeys for a moment, or for good: the rows drop and leave a gap over them.
            position.scrollTo(edge: .top)
        } else if let last = rows.last?.id {
            position.scrollTo(id: last, anchor: .bottom)
        }
    }

    /// A lazy stack guesses the height of a row it hasn't drawn, at about the average, so a row added under a very tall
    /// one is guessed at a screen or more. Following scrolls to that guess, and the transcript then shows nothing but
    /// the header and the composer (ANM-63): either no row is drawn there, or the rows turn out shorter and the scroll
    /// is left past their end. A chat that opens at its end lands on guesses too.
    ///
    /// So when no row is on screen, the transcript goes to where the newest row is. That is by offset, since asking again
    /// for the row it was already told to show changes nothing. A newest row with no place yet is asked for by its top,
    /// which draws it, and its place is taken from there.
    private func showRowsIfBlank() {
        guard isBlank else { return }
        Task {
            // The rows a scroll brings on screen report their frames after it.
            await Task.yield()
            guard isBlank, let newest = rows.last?.id else { return }
            if !isFollowing {
                layoutPass += 1
            } else if let frame = track.frames[newest] {
                position.scrollTo(y: max(0, frame.upperBound - heights.visible))
            } else {
                finding = newest
                position.scrollTo(id: newest, anchor: .top)
            }
        }
    }

    /// The row a blank transcript was looking for has its place: the end of it goes to the dock. Unless the person has
    /// scrolled away since, or a newer row has landed, which following goes to by itself.
    private func settleFinding(at frame: ClosedRange<CGFloat>) {
        let found = finding
        finding = nil
        guard isFollowing, found == rows.last?.id else { return }
        position.scrollTo(y: max(0, frame.upperBound - heights.visible))
    }

    /// Only at rest: a scroll on its way somewhere passes rows that aren't drawn yet.
    private var isBlank: Bool {
        scrollPhase == .idle && heights.visible > 0 && !track.showsRow(visibleHeight: heights.visible) && !rows.isEmpty
    }

    /// The arrow over the dock: back down to the newest row, following again.
    private func jumpToNewest() {
        isFollowing = true
        withAnimation(reduceMotion ? nil : DSMotion.standard) { followNewest() }
    }

    /// Back to the spot the person left this chat at. Its row is brought on screen first, since a lazy stack only
    /// measures the rows it draws; `settleReturn` then places it to the point. A row that is gone, as after an
    /// edit, opens the chat at its end instead.
    private func beginReturning() {
        guard let returning, !rows.isEmpty else { return }
        if !rows.contains(where: { $0.id == returning.row }) {
            self.returning = nil
            isFollowing = true
            followNewest()
        } else if track.frames[returning.row] == nil {
            position.scrollTo(id: returning.row, anchor: .top)
        }
    }

    /// Scrolls to the spot and checks that it landed, on each new measurement: the first ones come before the
    /// header's inset is known and land a point or two off. A spot that can't be reached is given up after a few
    /// tries, as when the chat is now shorter than it was.
    private func settleReturn() {
        guard let returning, let wanted = track.scrollY(for: returning) else { return }
        if abs(track.offset + track.topInset - wanted) < 0.5 || returnTries == 0 {
            self.returning = nil
            rememberPlace()
        } else {
            returnTries -= 1
            position.scrollTo(y: wanted)
        }
    }

    /// Tells the chat's model where the person is now. Not while still on the way back to where they were.
    private func rememberPlace() {
        guard returning == nil else { return }
        chat.place = TranscriptPlace(anchor: isFollowing ? nil : track.anchor, expanded: expanded)
    }

    /// The person sent from this screen: follow again from wherever they had scrolled, so their message and the reply
    /// land in view. A steer the agent takes later, or another device's message, leaves someone reading older work
    /// where they were.
    private func followLatest() {
        isFollowing = true
        expectSentMessage()
        guard let last = rows.last?.id else { return }
        // Asked for here: the closure the dock holds is from when the chat appeared, and the setting may have changed.
        withAnimation(UIAccessibility.isReduceMotionEnabled ? nil : .default) {
            position.scrollTo(id: last, anchor: .bottom)
        }
    }

    /// A message that starts a turn goes to the top of the screen when it lands. One sent into a running turn shows at
    /// the end of the chat at once, waiting to be read: that one isn't pinned (`TranscriptPin` skips steers).
    private func expectSentMessage() {
        if startsTurn { pin.expect(after: rows, at: clock()) }
    }

    private static func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    /// The transcript's rhythm: 4 between steers clubbed together, 8 between rows of work, 12 under a prompt so it
    /// sits close to what answers it, 24 after a settled answer before the next prompt, and 16 everywhere else.
    static func gap(before row: TranscriptRow, after previous: TranscriptRow) -> CGFloat {
        if previous.joinsNextSteer { return DSSpacing.xs }
        if row.isWork && previous.isWork { return DSSpacing.sm }
        if case .user = previous.content { return DSSpacing.md }
        if case .user = row.content, case .reply = previous.content, previous.entry != nil { return DSSpacing.xxl }
        return DSSpacing.lg
    }

    // MARK: Actions

    /// Nothing runs or waits, so a message sent now starts a turn.
    private var startsTurn: Bool {
        guard let session = store.session else { return false }
        return !TranscriptLayout.isActive(session: session, live: store.live) && session.pending.isEmpty
    }

    /// A row keeps the closures of the pass that drew it (`TranscriptRowView`), so each must do the same on every pass.
    private var actions: TranscriptActions {
        // Not while the chat is being summarised either.
        let canEdit = startsTurn && store.session?.compaction == nil
        return TranscriptActions(
            openTool: { app.navigator.open(.commandOutput(chat.id, $0)) },
            edit: canEdit ? { chat.composer.beginEditing($0, text: $1, in: store) } : nil,
            quote: chat.composer.quote,
            retry: retry,
            updateKey: {
                guard let provider = store.session.flatMap({ ModelProvider(rawValue: $0.model.provider) }) else { return }
                app.navigator.open(.apiKey(provider))
            },
            newChat: { app.navigator.open(.newChat) },
            image: { try await images.image($0) },
            takeBack: { chat.composer.takeBack(steer: $0, in: store.composerContext) },
            discard: { chat.composer.discard(steer: $0, in: store.composerContext) },
            toggle: toggle)
    }

    /// "Try again" on a failed run sends the person's message that started it again, as a new message, or "Try
    /// again." when the server's text started it (`TranscriptLayout.retryMessage(in:)`).
    private func retry() {
        guard !isRetrying else { return }
        let message = TranscriptLayout.retryMessage(in: store.entries) ?? RetryMessage(text: "Try again.", images: [])
        isRetrying = true
        isFollowing = true
        expectSentMessage()
        Task {
            await app.navigator.attempt("Couldn't do that") {
                // After a failed run the chat is idle, so the message starts a run; a busy chat says so.
                _ = try await app.outbox.send(
                    SubmitMessageRequest(
                        operationId: .random(), mode: .reject, text: message.text,
                        attachments: message.images.isEmpty ? nil : message.images),
                    to: store.conversation)
            }
            isRetrying = false
        }
    }

    /// Opens or closes a row in place. The row stays where the person tapped it and the rows below it move, so
    /// following stops: left on, it kept the last row at the dock and pushed the tapped row up, off the screen when
    /// a turn's work was long.
    private func toggle(_ id: String) {
        isFollowing = false
        withAnimation(reduceMotion ? nil : DSMotion.standard) {
            if expanded.remove(id) == nil { expanded.insert(id) }
        }
        rememberPlace()
    }

    private static func open(_ url: URL, in store: ConversationStore, _ navigator: Navigator) -> OpenURLAction.Result {
        switch ChatLink(url, paths: WorkspacePaths(session: store.session)) {
        case .file(let path, let line):
            guard let session = store.session else { return .discarded }
            navigator.open(.fileView(session.id, path: path, line: line))
            return .handled
        case .web:
            return .systemAction
        case nil:
            // Another app's address, such as `shortcuts:`: the agent's words must not start something on the phone.
            return .discarded
        }
    }
}

/// `followLatest` as the chat's dock gets it: one closure for good. A new one on every pass redrew the composer on
/// each streamed word.
///
/// The chat's own closure is held only while the chat is on screen. It captures the screen, whose state holds this
/// object: kept after the chat was gone, that ring kept every chat ever opened alive, with its rows and its images
/// (eleven of each after opening one chat eleven times, 2026-12-15).
final class FollowHook {
    var follow: (() -> Void)?
    private(set) lazy var call: @MainActor () -> Void = { [unowned self] in follow?() }
}

/// What decides when the page before the first held entry is asked for.
struct OlderPage: Hashable {
    let before: EntryID?
    let isLive: Bool
}

extension EnvironmentValues {
    /// Scrolls the chat to its newest row and keeps following. The chat hands it to its dock, so the composer can
    /// follow a message the person sends. Elsewhere it does nothing.
    @Entry var followLatest: @MainActor () -> Void = {}
}
