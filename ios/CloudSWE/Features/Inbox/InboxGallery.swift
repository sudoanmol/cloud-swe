import SwiftUI

extension GalleryCatalog {
    /// 03 Inbox and 03b Inbox empty, plus the loading and failed states the board doesn't draw.
    static var inbox: [GalleryEntry] {
        #if DEBUG
        return [
            GalleryEntry("inbox", artboard: "03 Inbox") {
                let sample = InboxSample(
                    .inbox, name: "default",
                    seen: ["Bump Pi and rerun codemode tests", "Audit the sandbox_not_ready path"])
                InboxScreen(store: sample.store, requests: sample.requests, readState: sample.read)
            },
            GalleryEntry("inbox", state: "empty", artboard: "03b Inbox empty") {
                let sample = InboxSample(SampleState(), name: "empty")
                InboxScreen(store: sample.store, requests: sample.requests, readState: sample.read)
            },
            GalleryEntry("inbox", state: "loading", artboard: "03 Inbox — loading") {
                let sample = InboxSample(.inbox, name: "loading", calls: .hold)
                InboxScreen(store: sample.store, requests: sample.requests, readState: sample.read)
            },
            GalleryEntry("inbox", state: "failed", artboard: "03 Inbox — failed") {
                let sample = InboxSample(.inbox, name: "failed", calls: .fail)
                InboxScreen(store: sample.store, requests: sample.requests, readState: sample.read)
            },
        ]
        #else
        return []
        #endif
    }
}

#if DEBUG
/// The sample service, store and read state one gallery entry runs on.
@MainActor
private struct InboxSample {
    /// How the sample answers the session list, which the inbox reads first.
    enum Calls {
        case answer
        /// Never answers, so the screen stays loading.
        case hold
        /// Fails, so the screen shows its failed state.
        case fail
    }

    let service: SampleService
    let store: SessionListStore
    let requests: InboxRequests
    let read: ReadState

    /// `name` keeps each entry's read state apart. Chats listed in `seen` were opened before the sample's now; every
    /// other chat counts as unread, so the `Unread` chip has something to show.
    init(_ state: SampleState, name: String, seen: [String] = [], calls: Calls = .answer) {
        let suite = "gallery.inbox.\(name)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        let read = ReadState(defaults: defaults, now: Sample.ago(days: 60))
        for chat in state.summaries where seen.contains(chat.title ?? "") {
            read.markRead(chat)
        }
        service = SampleService(state)
        switch calls {
        case .answer:
            break
        case .hold:
            // The inbox reads the chat list twice (its own pages, and the rows under them): hold both.
            service.onEvery(.sessions, .hold(SampleGate()))
        case .fail:
            service.onEvery(.sessions, .fail(.noAnswer))
        }
        store = SessionListStore(service: service, now: { Sample.now })
        requests = InboxRequests(service: service, sessions: store)
        self.read = read
    }
}
#endif
