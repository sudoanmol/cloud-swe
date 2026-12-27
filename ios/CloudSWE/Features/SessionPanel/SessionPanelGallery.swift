#if DEBUG
import SwiftUI

extension GalleryCatalog {
    static var sessionPanel: [GalleryEntry] {
        [
            panelEntry(),
            panelEntry("asleep", workspace: .stopped),
            panelEntry("no-starts", workspace: .waiting, wait: Sample.waitForStarts),
            panelEntry("loading") { $0.holdNext(.changes) },
        ]
    }

    /// The session panel over a dimmed plain background, at the top of the screen as the title pill pulls it down. The
    /// app shell owns the dim and the panel's place; the gallery shows both so the card's glass reads against a
    /// backdrop.
    private static func panelEntry(
        _ state: String = "default", workspace: Workspace.State = .running, wait: Workspace.Wait? = nil,
        prepare: @escaping (SampleService) -> Void = { _ in }
    ) -> GalleryEntry {
        GalleryEntry("session-panel", state: state) {
            let session = SampleState.darkModeChat.changing {
                $0.workspace = Workspace(id: $0.workspace.id, state: Open(workspace), wait: wait)
                if wait != nil { $0.run = .running("run-1") }
            }
            let service = SampleService(.chats)
            let _ = service.update {
                $0.sessions[session.id] = session
                $0.changes = Sample.changes(files: [], totals: .init(files: 6, added: 412, removed: 37))
            }
            let _ = prepare(service)
            ZStack(alignment: .top) {
                DSColor.background
                DSColor.scrim
                SessionPanelSheet(session: session, service: service)
                    .padding(.top, DSSpacing.xxxl + DSSpacing.xxl)
            }
            .ignoresSafeArea()
        }
    }
}
#endif
