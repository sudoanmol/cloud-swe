import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state on the board.
    static var chatMenu: [GalleryEntry] {
        #if DEBUG
        ChatMenuGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum ChatMenuGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("chat-menu", state: "idle", artboard: "15 Chat menu") {
                ChatMenuGalleryHost(session: SampleState.darkModeChat, showsStop: false, mode: .idle)
            },
            GalleryEntry("chat-menu", state: "running", artboard: "15b Chat menu while running") {
                ChatMenuGalleryHost(session: SampleState.retryChat, showsStop: true, mode: .running)
            },
            GalleryEntry("chat-menu", state: "renaming", artboard: "15 Chat menu") {
                ChatMenuGalleryHost(session: SampleState.darkModeChat, showsStop: false, mode: .renaming)
            },
            GalleryEntry("chat-menu", state: "failed", artboard: "15 Chat menu") {
                ChatMenuGalleryHost(session: SampleState.darkModeChat, showsStop: false, mode: .failed)
            },
        ]
    }
}

/// The state a gallery entry stages. `renaming` and `failed` are the alert states nobody drew.
private enum ChatMenuGalleryMode {
    case idle, running, renaming, failed
}

/// Hosts the menu panel over a plain canvas, backed by a real `SampleService` so every row does its real work.
private struct ChatMenuGalleryHost: View {
    let session: Session
    let showsStop: Bool
    let mode: ChatMenuGalleryMode
    @State private var rig = ChatMenuGalleryRig()
    @State private var prepared = false

    var body: some View {
        ZStack(alignment: .topTrailing) {
            DSColor.background
            ChatMenuPanel(model: rig.model, session: session, showsStop: showsStop, stop: {})
                .padding(.top, ChatMenuMetrics.panelTop)
                .padding(.trailing, ChatMenuMetrics.panelTrailing)
        }
        .ignoresSafeArea()
        .chatMenuAlerts(rig.model)
        .task {
            guard !prepared else { return }
            prepared = true
            await rig.store.chats.refresh()
            switch mode {
            case .idle, .running:
                break
            case .renaming:
                rig.model.beginRename(session)
            case .failed:
                rig.service.onNext(.archiveSession, .fail(.refusal(.sessionNotIdle)))
                _ = await rig.model.archive(session)
            }
        }
    }
}

@MainActor
private final class ChatMenuGalleryRig {
    let service: SampleService
    let store: SessionListStore
    let model: ChatMenuModel

    init() {
        let service = SampleService(.chats)
        self.service = service
        self.store = SessionListStore(service: service, now: { Sample.now })
        self.model = ChatMenuModel(store: store, service: service)
    }
}
#endif
