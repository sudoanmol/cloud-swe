import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state.
    static var files: [GalleryEntry] {
        #if DEBUG
        FilesGallery.folders + FilesGallery.fileViews
        #else
        []
        #endif
    }
}

#if DEBUG
private enum FilesGallery {
    static var folders: [GalleryEntry] {
        [
            GalleryEntry("files", title: "Files") { FilesSample() },
            GalleryEntry("files", state: "folder", title: "Files") {
                FilesSample(path: "cloud-swe/server/src/git")
            },
            GalleryEntry("files", state: "search", title: "Files — search") { FilesSample(query: "ts") },
            GalleryEntry("files", state: "waking", title: "Files waking") {
                FilesSample(workspace: .stopped) { _ = $0.holdNext(.files) }
            },
            GalleryEntry("files", state: "cut-short", title: "Files cut short") {
                FilesSample { service in
                    service.update { $0.directories[root] = Sample.directory(root, truncated: true) }
                }
            },
            GalleryEntry("files", state: "failed", title: "Files — failed") {
                FilesSample { $0.onEvery(.files, .fail(.refusal(.sandboxUnreachable))) }
            },
            GalleryEntry("files", state: "loading", title: "Files — loading") {
                FilesSample { _ = $0.holdNext(.files) }
            },
            GalleryEntry("files", state: "deleted", title: "Sandbox deleted") {
                FilesSample(workspace: .deleted) { $0.onEvery(.files, .fail(.refusal(.sandboxDeleted))) }
            },
            GalleryEntry("files", state: "limit", title: "Wake blocked by limit") {
                FilesSample(workspace: .stopped) { $0.onEvery(.files, .fail(.refusal(.sandboxLimitReached))) }
            },
            GalleryEntry("files", state: "empty", title: "Files — empty") {
                FilesSample(path: "cloud-swe/docs") { service in
                    service.update { $0.directories["cloud-swe/docs"] = Sample.directory("cloud-swe/docs", entries: []) }
                }
            },
            GalleryEntry("files", state: "no-results", title: "Files — no results") { FilesSample(query: "webhook") },
        ]
    }

    static var fileViews: [GalleryEntry] {
        [
            GalleryEntry("file-view", title: "File view") { FileViewSample() },
            GalleryEntry("file-view", state: "line-range", title: "File view") {
                FileViewSample(lines: 42...46)
            },
            GalleryEntry("file-view", state: "wrap", title: "File view") {
                FileViewSample(lines: 42...46, wrap: true)
            },
            GalleryEntry("file-view", state: "too-large", title: "File too large") {
                FileViewSample(path: seedData)
            },
            GalleryEntry("file-view", state: "binary", title: "Binary file") {
                FileViewSample(path: architecture)
            },
            GalleryEntry("file-view", state: "waking", title: "Files waking") {
                FileViewSample(workspace: .stopped) { _ = $0.holdNext(.fileContent) }
            },
            GalleryEntry("file-view", state: "loading", title: "File view — loading") {
                FileViewSample { _ = $0.holdNext(.fileContent) }
            },
            GalleryEntry("file-view", state: "failed", title: "File view — failed") {
                FileViewSample(path: "cloud-swe/server/src/git/missing.ts")
            },
        ]
    }

    static let root = "cloud-swe"
    static let proxy = "cloud-swe/server/src/git/proxy.ts"
    static let seedData = "cloud-swe/server/test/fixtures/seed-data.json"
    static let architecture = "cloud-swe/docs/architecture.png"

    /// `.chats` with a file over the server's limit and a binary file to open.
    static func service(_ prepare: (SampleService) -> Void) -> SampleService {
        let service = SampleService(.chats)
        service.update { state in
            state.files[seedData] = Sample.fileContent(seedData, kind: .tooLarge(limit: FileLimits.textBytes))
            state.files[architecture] = Sample.fileContent(architecture, kind: .binary, size: 214 * 1024)
        }
        prepare(service)
        return service
    }

    static var session: SessionID { SampleState.retryChat.id }
}

/// The Files screen in its own navigation stack, as the chat's tab shows it.
private struct FilesSample: View {
    let path: String
    let query: String
    let workspace: Workspace.State
    @State private var service: SampleService

    init(
        path: String = FilesGallery.root, query: String = "", workspace: Workspace.State = .running,
        prepare: (SampleService) -> Void = { _ in }
    ) {
        self.path = path
        self.query = query
        self.workspace = workspace
        _service = State(initialValue: FilesGallery.service(prepare))
    }

    var body: some View {
        PushedSample {
            FilesScreen(
                service: service, session: FilesGallery.session, path: path, workspace: workspace, query: query)
        }
    }
}

private struct FileViewSample: View {
    let path: String
    let lines: ClosedRange<Int>?
    let wrap: Bool
    let workspace: Workspace.State
    @State private var service: SampleService

    init(
        path: String = FilesGallery.proxy, lines: ClosedRange<Int>? = nil, wrap: Bool = false,
        workspace: Workspace.State = .running, prepare: (SampleService) -> Void = { _ in }
    ) {
        self.path = path
        self.lines = lines
        self.wrap = wrap
        self.workspace = workspace
        _service = State(initialValue: FilesGallery.service(prepare))
    }

    var body: some View {
        PushedSample {
            FileViewScreen(
                service: service, session: FilesGallery.session, path: path, lines: lines, workspace: workspace,
                wrap: wrap)
        }
    }
}

/// The screen pushed one level into a navigation stack, so the bar has its back button as in the app.
private struct PushedSample<Screen: View>: View {
    @ViewBuilder let screen: () -> Screen
    @State private var isPushed = true

    var body: some View {
        NavigationStack {
            DSColor.background
                .ignoresSafeArea()
                .navigationDestination(isPresented: $isPushed, destination: screen)
        }
    }
}
#endif
