import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state on the board.
    static var sessionPanel: [GalleryEntry] {
        #if DEBUG
        SessionPanelGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum SessionPanelGallery {
    static var entries: [GalleryEntry] {
        panel + commands + output
    }

    // MARK: 16 and 16c

    private static var panel: [GalleryEntry] {
        [
            GalleryEntry("session-panel", artboard: "16 Session panel") {
                PanelPreview(
                    session: SampleState.darkModeChat.changing { $0.workspace = Workspace(id: $0.workspace.id, state: Open(.running)) },
                    service: SampleService(boardState(.running)))
            },
            GalleryEntry("session-panel", state: "asleep", artboard: "16c Panel, sandbox asleep") {
                PanelPreview(session: SampleState.darkModeChat, service: SampleService(SampleState.chats))
            },
            GalleryEntry("session-panel", state: "loading", artboard: "not drawn") {
                loadingPanel()
            },
        ]
    }

    // MARK: 16b

    private static var commands: [GalleryEntry] {
        [
            GalleryEntry("background-commands", artboard: "16b Background commands") {
                CommandsPreview(session: SampleState.retryChat, service: SampleService(.chats))
            },
            GalleryEntry("background-commands", state: "empty", artboard: "not drawn") {
                CommandsPreview(
                    session: Sample.session(title: "Try E2B desktop sandboxes", workspace: .running),
                    service: SampleService(.chats))
            },
        ]
    }

    // MARK: 12, opened from the list

    private static var output: [GalleryEntry] {
        [
            GalleryEntry("background-commands", state: "output", artboard: "12 Command output") {
                OutputPreview()
            },
            GalleryEntry("background-commands", state: "failed", artboard: "not drawn") {
                OutputPreview(failing: true)
            },
        ]
    }

    /// 16's changes row: 6 files, +412 −37, as the board draws the totals. The panel asks for no patches.
    private static func boardState(_ workspace: Workspace.State) -> SampleState {
        var state = SampleState.chats
        state.changes = boardChanges
        let session = SampleState.darkModeChat.changing { $0.workspace = Workspace(id: $0.workspace.id, state: Open(workspace)) }
        state.sessions[session.id] = session
        return state
    }

    /// The panel with its one changes read still on its way.
    private static func loadingPanel() -> PanelPreview {
        let service = SampleService(boardState(.running))
        _ = service.holdNext(.changes)
        return PanelPreview(
            session: SampleState.darkModeChat.changing { $0.workspace = Workspace(id: $0.workspace.id, state: Open(.running)) }, service: service)
    }

    private static var boardChanges: Changes {
        let added = [300, 40, 40, 20, 8, 4]
        let removed = [20, 8, 5, 2, 1, 1]
        let names = [
            "src/theme.ts", "src/scoreboard/Scoreboard.tsx", "src/scoreboard/ThemeToggle.tsx",
            "src/scoreboard/theme.test.ts", "docs/architecture.md", "package.json",
        ]
        let files = names.indices.map { index in
            Sample.fileChange(
                names[index], added: added[index], removed: removed[index], patch: nil)
        }
        return Changes(
            repo: "bubbles", scope: Open(.branch), base: .init(ref: "origin/main", sha: "9f2c1e7a4b8d"),
            head: "3a71d05c9e42", files: files,
            totals: .init(files: files.count, added: added.reduce(0, +), removed: removed.reduce(0, +)),
            truncated: false)
    }
}

/// 16 and 16c over a dimmed plain background, at the top of the screen as the title pill pulls it down. The app shell
/// owns the dim and the panel's place; the gallery shows both so the card's glass reads against a backdrop.
private struct PanelPreview: View {
    let session: Session
    let service: SampleService

    var body: some View {
        ZStack(alignment: .top) {
            DSColor.background
            DSColor.scrim
            SessionPanelSheet(session: session, service: service)
                .padding(.top, DSSpacing.xxxl + DSSpacing.xxl)
        }
        .ignoresSafeArea()
    }
}

/// 16b over a plain background, in the sheet the app shell presents.
private struct CommandsPreview: View {
    let session: Session
    let service: SampleService

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) {
                BackgroundCommandsScreen(session: session, service: service, now: { Sample.now })
                    .presentationBackground(DSColor.background)
                    .presentationCornerRadius(DSRadius.sheet)
            }
    }
}

/// 12: the proxy test command's output, with the board's 14.2 s run and its saved text.
private struct OutputPreview: View {
    var failing = false

    private static let command = Sample.backgroundCommand(
        "pnpm --filter server test proxy",
        state: Sample.exited(code: 0, at: Sample.ago(minutes: 2)),
        startedAt: Sample.ago(minutes: 2).addingTimeInterval(-14.2))
    private static let session = Sample.session(
        title: "Retry Git proxy pushes on 429", workspace: .running, backgroundCommands: [command])

    private static var state: SampleState {
        var state = SampleState()
        state.add(session)
        state.outputs[command.id] = Sample.backgroundOutput(Sample.testOutput, command: command)
        return state
    }

    private var service: SampleService {
        let service = SampleService(Self.state)
        if failing { service.onEvery(.backgroundOutput, .fail(.noAnswer)) }
        return service
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) {
                BackgroundOutputScreen(
                    sessionID: Self.session.id, commandID: Self.command.id,
                    service: service, now: { Sample.now })
                    .presentationBackground(DSColor.background)
                    .presentationCornerRadius(DSRadius.sheet)
            }
    }
}
#endif
