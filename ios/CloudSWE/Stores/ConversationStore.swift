import Foundation
import Observation

/// One conversation's transcript, kept live from its event stream. Screens read it; all stream rules live in
/// `ConversationState`, and this class only opens, watches and reopens the stream.
@Observable
final class ConversationStore {
    enum Connection: Hashable, Sendable {
        /// Not started, or stopped.
        case idle
        /// Opening the first stream after `start()`.
        case connecting
        /// Events are arriving.
        case live
        /// The stream dropped or went silent, and a new one is being opened.
        case reconnecting
        /// The server refused the sign-in token. The store has stopped; the app goes back to sign-in.
        case signedOut
    }

    /// About twice the server's 15-second heartbeat. This long without any event means the connection is dead (rule 4).
    static let silenceLimit: Duration = .seconds(30)
    /// The wait before each reconnect after a stream throws or ends, growing per failure in a row.
    static let backoff: [Duration] = [.seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(15)]

    private(set) var state: ConversationState
    private(set) var connection: Connection
    private(set) var isLoadingOlder = false

    @ObservationIgnored private let sessionID: SessionID
    @ObservationIgnored private let feed: (any ConversationFeed)?
    @ObservationIgnored private let clock: any Clock<Duration>
    @ObservationIgnored private var stream: Task<Void, Never>?
    @ObservationIgnored private var watchdog: Task<Void, Never>?
    @ObservationIgnored private var retry: Task<Void, Never>?
    /// Bumped on every open and stop, so a callback from an older stream, watchdog or retry does nothing.
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var failures = 0

    init(feed: any ConversationFeed, conversation: ConversationRef, clock: any Clock<Duration> = ContinuousClock()) {
        self.feed = feed
        self.clock = clock
        sessionID = conversation.session
        state = ConversationState(conversation: conversation.conversation)
        connection = .idle
    }

    /// Shows a snapshot and never connects: for the screen gallery and previews.
    init(snapshot: Snapshot, connection: Connection = .live) {
        feed = nil
        clock = ContinuousClock()
        sessionID = snapshot.session.id
        state = ConversationState(snapshot: snapshot)
        self.connection = connection
    }

    isolated deinit {
        cancelTasks()
    }

    /// The conversation shown. It changes when the session is rewound.
    var conversation: ConversationRef { ConversationRef(session: sessionID, conversation: state.conversation) }
    /// Null until the first event arrives.
    var session: Session? { state.session }
    var entries: [Entry] { state.entries }
    var live: LiveState { state.live }
    var canLoadOlder: Bool { feed != nil && state.nextCursor != nil && !isLoadingOlder }

    /// Opens the stream. After `stop()`, it resumes from what is held.
    func start() {
        guard feed != nil, connection == .idle else { return }
        connection = .connecting
        failures = 0
        open(state.resume)
    }

    /// Closes the stream, as when the app goes to the background. What is held stays.
    func stop() {
        guard connection != .signedOut else { return }
        cancelTasks()
        connection = .idle
    }

    /// Tells the store about a rewind this app made, from its receipt, so the move to the new conversation drops the
    /// cut entries and continues without a snapshot when it can.
    func rewound(_ receipt: RewindReceipt, before cut: EntryID) {
        state.expectRewind(to: receipt.conversationId, cut: cut)
    }

    /// Fetches the page before the first held entry (rule 9). One at a time: a call while one is loading does nothing.
    func loadOlder() async {
        guard let feed, let cursor = state.nextCursor, !isLoadingOlder else { return }
        isLoadingOlder = true
        defer { isLoadingOlder = false }
        do {
            let page = try await feed.history(of: conversation, PageQuery(cursor: cursor))
            state.prepend(page, requestedWith: cursor)
        } catch ServiceError.signedOut {
            signOut()
        } catch {
            // Left as it was; the screen asks again when the top of the transcript shows again.
        }
    }

    // MARK: The connection

    private func open(_ resume: StreamResume) {
        guard let feed else { return }
        cancelTasks()
        let current = generation
        let events = feed.events(of: conversation, resume: resume)
        stream = Task { [weak self] in
            do {
                for try await message in events {
                    guard let self, self.generation == current else { return }
                    self.receive(message)
                }
                self?.ended(current, error: nil)
            } catch {
                self?.ended(current, error: error)
            }
        }
        watch(current)
    }

    private func receive(_ message: StreamMessage) {
        connection = .live
        failures = 0
        watch(generation)
        switch state.apply(message) {
        case .proceed: break
        case .reconnect(let resume):
            connection = .reconnecting
            open(resume)
        case .switchConversation(let change):
            connection = .connecting
            open(change.resume)
        }
    }

    /// Rule 4: restarted on every event; firing means about 30 seconds passed without one.
    private func watch(_ current: Int) {
        watchdog?.cancel()
        watchdog = Task { [weak self, clock] in
            do { try await clock.sleep(for: Self.silenceLimit) } catch { return }
            guard let self, self.generation == current else { return }
            self.connection = .reconnecting
            self.open(self.state.resume)
        }
    }

    private func ended(_ current: Int, error: (any Error)?) {
        guard generation == current else { return }
        if let error = error as? ServiceError, error == .signedOut { return signOut() }
        cancelTasks()
        connection = .reconnecting
        let delay = Self.backoff[min(failures, Self.backoff.count - 1)]
        failures += 1
        let next = generation
        retry = Task { [weak self, clock] in
            do { try await clock.sleep(for: delay) } catch { return }
            guard let self, self.generation == next else { return }
            self.open(self.state.resume)
        }
    }

    private func signOut() {
        cancelTasks()
        connection = .signedOut
    }

    private func cancelTasks() {
        generation += 1
        stream?.cancel()
        watchdog?.cancel()
        retry?.cancel()
        stream = nil
        watchdog = nil
        retry = nil
    }
}
