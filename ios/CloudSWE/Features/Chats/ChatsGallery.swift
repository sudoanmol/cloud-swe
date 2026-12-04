import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state on the board.
    static var chats: [GalleryEntry] {
        #if DEBUG
        chatList + search
        #else
        []
        #endif
    }
}

#if DEBUG
extension GalleryCatalog {
    private static var chatList: [GalleryEntry] {
        [
            GalleryEntry("chats", artboard: "04 Chats") { ChatsSample() },
            // The system reveals swipe actions and lifts the preview only for a finger: swipe the third row left.
            GalleryEntry("chats", state: "swipe", artboard: "04b Chats swipe") { ChatsSample() },
            // Long-press the third row. The card shows the message the board writes out on it.
            GalleryEntry("chats", state: "preview", artboard: "04c Chats preview") {
                ChatsSample(state: .chatsWithLongNewestMessage)
            },
            GalleryEntry("chats", state: "archived", artboard: "04d Chats archived") { ChatsSample(chip: .archived) },
            // Swipe the first row left.
            GalleryEntry("chats", state: "archived-swipe", artboard: "04e Chats archived swipe") {
                ChatsSample(chip: .archived)
            },
            GalleryEntry("chats", state: "empty", artboard: "04f Chats empty") { ChatsSample(state: SampleState()) },
            GalleryEntry("chats", state: "offline", artboard: "04g Chats offline") { ChatsSample(goesOffline: true) },
            GalleryEntry("chats", state: "loading", artboard: "not drawn") {
                ChatsSample { _ = $0.holdNext(.sessions) }
            },
            GalleryEntry("chats", state: "failed", artboard: "not drawn") {
                ChatsSample { $0.onEvery(.sessions, .fail(.refusal(.internalError))) }
            },
        ]
    }

    private static var search: [GalleryEntry] {
        [
            GalleryEntry("search", artboard: "05 Search") { SearchSample(state: .searchAsDrawn, query: "retry") },
            GalleryEntry("search", state: "no-results", artboard: "05b Search no results") {
                SearchSample(state: .chats, query: "webhook retry")
            },
            GalleryEntry("search", state: "loading", artboard: "not drawn") {
                SearchSample(state: .search, query: "retry") { _ = $0.holdNext(.searchSessions) }
            },
            GalleryEntry("search", state: "failed", artboard: "not drawn") {
                SearchSample(state: .search, query: "retry") { $0.onEvery(.searchSessions, .fail(.noAnswer)) }
            },
        ]
    }
}

/// One sample account with the stores a screen takes, made once for as long as the entry is on screen.
private final class ChatsWorld {
    let service: SampleService
    let store: SessionListStore
    let readState: ReadState
    /// The time the store reads, which the offline entry moves.
    let clock: SampleClock

    init(_ state: SampleState) {
        let service = SampleService(state)
        let clock = SampleClock()
        self.service = service
        self.clock = clock
        store = SessionListStore(service: service, now: { clock.now })
        readState = Self.readState(for: state)
    }

    /// Only the scoreboard chat is unread, as the board draws it.
    private static func readState(for state: SampleState) -> ReadState {
        let name = "chats-gallery"
        let defaults = UserDefaults(suiteName: name) ?? .standard
        defaults.removePersistentDomain(forName: name)
        let readState = ReadState(defaults: defaults, now: Sample.ago(days: 60))
        for chat in state.summaries where chat.id != SampleState.darkModeChat.id {
            readState.markRead(chat)
        }
        return readState
    }
}

private final class SampleClock {
    var now = Sample.now
}

private struct ChatsSample: View {
    let chip: ChatChip
    let goesOffline: Bool
    @State private var world: ChatsWorld
    @State private var isReady: Bool

    init(
        state: SampleState = .chats, chip: ChatChip = .all, goesOffline: Bool = false,
        prepare: (SampleService) -> Void = { _ in }
    ) {
        let world = ChatsWorld(state)
        prepare(world.service)
        self.chip = chip
        self.goesOffline = goesOffline
        _world = State(initialValue: world)
        _isReady = State(initialValue: !goesOffline)
    }

    var body: some View {
        NavigationStack {
            if isReady {
                ChatsScreen(store: world.store, readState: world.readState, chip: chip)
            }
        }
        .task {
            if goesOffline && !isReady { await goOffline() }
        }
    }

    /// Loads the list two minutes ago, then loses the connection, so the screen's own fetch fails.
    private func goOffline() async {
        world.clock.now = Sample.ago(minutes: 2)
        await world.store.chats.refresh()
        world.clock.now = Sample.now
        world.service.onEvery(.sessions, .fail(.noAnswer))
        isReady = true
    }
}

private struct SearchSample: View {
    @State private var world: ChatsWorld
    @State private var model: SearchModel

    init(state: SampleState, query: String, prepare: (SampleService) -> Void = { _ in }) {
        let world = ChatsWorld(state)
        prepare(world.service)
        _world = State(initialValue: world)
        _model = State(initialValue: SearchModel(store: world.store, text: query))
    }

    var body: some View {
        NavigationStack {
            SearchScreen(store: world.store, readState: world.readState, model: model)
        }
    }
}

extension SampleState {
    /// 04c: the long-pressed chat's newest message is the long one the card shows.
    fileprivate static var chatsWithLongNewestMessage: SampleState {
        var state = chats
        state.rewrite(darkModeChat.id) {
            $0.preview =
                "Dark mode is in. The scoreboard follows the system setting and remembers a manual override. I added tests for both and opened a pull request."
        }
        return state
    }

    /// 05 draws the keep-alive chat with no status, so here it has finished.
    fileprivate static var searchAsDrawn: SampleState {
        var state = search
        state.rewrite(SessionID(Sample.uuid(for: "Fix the flaky keep-alive test"))) {
            $0.run = .completed("run-flaky")
            $0.openRequests = 0
        }
        return state
    }

    private mutating func rewrite(_ id: SessionID, _ change: (inout SummaryDraft) -> Void) {
        guard let index = summaries.firstIndex(where: { $0.id == id }) else { return }
        let row = summaries[index]
        var draft = SummaryDraft(preview: row.preview, run: row.run, openRequests: row.openRequests)
        change(&draft)
        summaries[index] = Sample.summary(
            id: row.id, title: row.title, preview: draft.preview, run: draft.run, openRequests: draft.openRequests,
            activeConversationId: row.activeConversationId, repo: row.baseRepo?.name, archivedAt: row.archivedAt,
            createdAt: row.createdAt, updatedAt: row.updatedAt)
    }
}

private struct SummaryDraft {
    var preview: String?
    var run: RunState
    var openRequests: Int
}
#endif
