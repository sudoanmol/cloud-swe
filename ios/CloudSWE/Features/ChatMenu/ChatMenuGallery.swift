#if DEBUG
import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state.
    static var chatMenu: [GalleryEntry] { ChatMenuGallery.entries }
}

private enum ChatMenuGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("chat-menu", state: "idle", title: "Chat menu") {
                ChatMenuGalleryHost(session: SampleState.darkModeChat, showsStop: false, mode: .idle)
            },
            GalleryEntry("chat-menu", state: "running", title: "Chat menu while running") {
                ChatMenuGalleryHost(session: SampleState.retryChat, showsStop: true, mode: .running)
            },
            GalleryEntry("chat-menu", state: "renaming", title: "Chat menu") {
                ChatMenuGalleryHost(session: SampleState.darkModeChat, showsStop: false, mode: .renaming)
            },
            GalleryEntry("chat-menu", state: "failed", title: "Chat menu") {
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
                await ChatMenuPanel(model: rig.model, session: session, showsStop: false, stop: {}).archive()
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

/// The menu drawn as its own floating panel, for the gallery: a system `Menu` can't be opened from code, so the rows
/// are shown on their own over a plain background. Same actions and model as `ChatMenu`.
private struct ChatMenuPanel: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let model: ChatMenuModel
    let session: Session
    let showsStop: Bool
    let stop: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            if showsStop {
                DSMenuRow(
                    "Stop the run", systemImage: "stop.fill", layout: .trailingIcon, isDestructive: true, action: stop)
            }
            DSMenuRow("Rename", systemImage: "pencil", layout: .trailingIcon) { model.beginRename(session) }
            DSMenuRow("Compact context", systemImage: "rectangle.compress.vertical", layout: .trailingIcon) {
                Task { await model.compact(session) }
            }
            if session.archivedAt == nil {
                DSMenuRow("Archive", systemImage: "archivebox", layout: .trailingIcon) {
                    Task { await archive() }
                }
            } else {
                DSMenuRow("Unarchive", systemImage: "square.and.arrow.up", layout: .trailingIcon) {
                    Task { await model.unarchive(session) }
                }
            }
        }
        .padding(DSSpacing.sm)
        .frame(
            width: dynamicTypeSize.isAccessibilitySize
                ? ChatMenuMetrics.panelAccessibleWidth : ChatMenuMetrics.panelWidth)
        .background(
            DSColor.surfaceElevated, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous)
        )
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous)
                .strokeBorder(DSColor.glassBorder, lineWidth: DSSize.hairline)
        }
        .shadow(color: DSColor.shadow, radius: ChatMenuMetrics.panelShadowRadius, y: ChatMenuMetrics.panelShadowY)
    }

    /// The app shows a refused archive over the screen the person went back to; the gallery has none, so it shows it
    /// with the menu's own alert, which looks the same.
    func archive() async {
        if let refusal = await model.archive(session) {
            model.failure = ChatMenuModel.Failure(title: refusal.title, message: refusal.message)
        }
    }
}

/// Measurements for the menu panel.
private nonisolated enum ChatMenuMetrics {
    /// The floating panel's width, and where it sits from the screen's top and trailing edges. The panel widens at
    /// accessibility text sizes so a label stops hyphenating mid-word.
    static let panelWidth: CGFloat = 248
    static let panelAccessibleWidth: CGFloat = 340
    static let panelTop: CGFloat = 112
    static let panelTrailing: CGFloat = 12

    static let panelShadowRadius: CGFloat = 20
    static let panelShadowY: CGFloat = 16
}
#endif
