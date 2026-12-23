#if DEBUG
import SwiftUI

extension GalleryCatalog {
    static var chats: [GalleryEntry] {
        [
            // The system reveals the swipe actions only for a finger.
            GalleryEntry("chats") { chatsScreen(GalleryLists(.chats)) },
            // What a long press on a row lifts out.
            GalleryEntry("chats", state: "preview") {
                ChatPreviewCard(chat: longChat, now: Sample.now)
            },
            GalleryEntry("chats", state: "archived") {
                chatsScreen(GalleryLists(.chats), filter: .archived)
            },
            GalleryEntry("chats", state: "empty") { chatsScreen(GalleryLists(SampleState())) },
            GalleryEntry("chats", state: "offline") {
                let lists = GalleryLists(.chats)
                chatsScreen(lists).task {
                    lists.now = Sample.ago(minutes: 2)
                    await lists.store.chats.refresh()
                    lists.now = Sample.now
                    lists.service.onEvery(.sessions, .fail(.noAnswer))
                    await lists.store.chats.refresh()
                }
            },
            GalleryEntry("chats", state: "loading") {
                chatsScreen(GalleryLists(.chats) { _ = $0.holdNext(.sessions) })
            },
            GalleryEntry("chats", state: "failed") {
                chatsScreen(GalleryLists(.chats) { $0.onEvery(.sessions, .fail(.refusal(.internalError))) })
            },
            GalleryEntry("search") { searchScreen(GalleryLists(.search), "retry") },
            GalleryEntry("search", state: "no-results") {
                searchScreen(GalleryLists(.chats), "webhook retry")
            },
            GalleryEntry("search", state: "loading") {
                searchScreen(GalleryLists(.search) { _ = $0.holdNext(.searchSessions) }, "retry")
            },
            GalleryEntry("search", state: "failed") {
                searchScreen(GalleryLists(.search) { $0.onEvery(.searchSessions, .fail(.noAnswer)) }, "retry")
            },
        ]
    }

    private static func chatsScreen(_ lists: GalleryLists, filter: ChatFilter = .all) -> some View {
        NavigationStack { ChatsScreen(store: lists.store, readState: lists.readState, filter: filter) }
    }

    private static func searchScreen(_ lists: GalleryLists, _ query: String) -> some View {
        let model = SearchModel(store: lists.store, text: query)
        return NavigationStack { SearchScreen(store: lists.store, readState: lists.readState, model: model) }
    }

    private static var longChat: SessionSummary {
        Sample.summary(
            title: SampleState.darkModeChat.title,
            preview: """
                Dark mode is in. The scoreboard follows the system setting and remembers a manual override. I added \
                tests for both and opened a pull request.
                """, repo: "sudoanmol/bubbles", updatedAt: Sample.ago(hours: 2))
    }
}

/// One sample account with the stores the Inbox, Chats and Search screens take.
final class GalleryLists {
    let service: SampleService
    let readState: ReadState
    var now = Sample.now
    private(set) lazy var store = SessionListStore(service: service, now: { self.now })

    /// - Parameter opened: the chats read before the sample's now. Every other one is unread.
    init(
        _ state: SampleState, prepare: (SampleService) -> Void = { _ in },
        opened: (SessionSummary) -> Bool = { $0.id != SampleState.darkModeChat.id }
    ) {
        let suite = "gallery.lists"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        readState = ReadState(defaults: defaults, now: Sample.ago(days: 60))
        for chat in state.summaries where opened(chat) { readState.markRead(chat) }
        service = SampleService(state)
        prepare(service)
    }
}
#endif
