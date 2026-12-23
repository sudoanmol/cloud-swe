#if DEBUG
import SwiftUI

extension GalleryCatalog {
    static var inbox: [GalleryEntry] {
        [
            GalleryEntry("inbox") {
                let opened = ["Bump Pi and rerun codemode tests", "Audit the sandbox_not_ready path"]
                inboxScreen(GalleryLists(.inbox, opened: { opened.contains($0.title ?? "") }))
            },
            GalleryEntry("inbox", state: "empty") { inboxScreen(GalleryLists(SampleState())) },
            GalleryEntry("inbox", state: "loading") {
                // It reads the chat list twice: for its own cards, and for the rows under them.
                inboxScreen(GalleryLists(.inbox) { $0.onEvery(.sessions, .hold(SampleGate())) })
            },
            GalleryEntry("inbox", state: "failed") {
                inboxScreen(GalleryLists(.inbox) { $0.onEvery(.sessions, .fail(.noAnswer)) })
            },
        ]
    }

    private static func inboxScreen(_ lists: GalleryLists) -> InboxScreen {
        InboxScreen(
            store: lists.store, requests: InboxRequests(service: lists.service, sessions: lists.store),
            readState: lists.readState)
    }
}
#endif
