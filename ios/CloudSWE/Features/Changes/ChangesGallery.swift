import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns: every Changes and Compare artboard, plus loading and failed states.
    static var changes: [GalleryEntry] {
        #if DEBUG
        ChangesGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum ChangesGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("changes", artboard: "18 Changes") {
                ChangesSample(
                    state: boardState(changes: boardChanges),
                    initialCollapsed: [CodeViewerSamples.testPath, CodeViewerSamples.docsPath]
                )
            },
            GalleryEntry("compare", artboard: "18b Compare") {
                CompareSample(state: boardState(changes: boardChanges))
            },
            GalleryEntry("changes", state: "waking", artboard: "18c Changes waking") {
                ChangesSample(
                    state: boardState(changes: boardChanges),
                    workspaceState: .stopped
                ) { service in
                    _ = service.holdNext(.changes)
                    _ = service.holdNext(.gitRefs)
                }
            },
            GalleryEntry("changes", state: "cut-short", artboard: "18d Changes cut short") {
                ChangesSample(state: boardState(changes: cutShortChanges))
            },
            GalleryEntry("changes", state: "empty", artboard: "18e No changes") {
                ChangesSample(state: boardState(changes: emptyChanges))
            },
            GalleryEntry("changes", state: "deleted", artboard: "18f Sandbox deleted") {
                ChangesSample(
                    state: boardState(changes: boardChanges),
                    workspaceState: .deleted
                ) { service in
                    service.onEvery(.changes, .fail(.refusal(.sandboxDeleted)))
                    service.onEvery(.gitRefs, .fail(.refusal(.sandboxDeleted)))
                }
            },
            GalleryEntry("changes", state: "limit", artboard: "18g Wake blocked by limit") {
                ChangesSample(
                    state: boardState(changes: boardChanges),
                    workspaceState: .stopped
                ) { service in
                    service.onEvery(.changes, .fail(.refusal(.sandboxLimitReached)))
                    service.onEvery(.gitRefs, .fail(.refusal(.sandboxLimitReached)))
                }
            },
            GalleryEntry("changes", state: "loading", artboard: "not drawn") {
                ChangesSample(
                    state: boardState(changes: boardChanges),
                    workspaceState: .running
                ) { service in
                    _ = service.holdNext(.changes)
                    _ = service.holdNext(.gitRefs)
                }
            },
            GalleryEntry("changes", state: "failed", artboard: "not drawn") {
                ChangesSample(
                    state: boardState(changes: boardChanges),
                    workspaceState: .running
                ) { service in
                    service.onEvery(.changes, .fail(.refusal(.sandboxUnreachable)))
                    service.onEvery(.gitRefs, .fail(.refusal(.sandboxUnreachable)))
                }
            },
        ]
    }

    private static func boardState(changes: Changes) -> SampleState {
        var state = SampleState.chats
        state.changes = changes
        state.refs = Sample.gitRefs()
        return state
    }

    private static var boardChanges: Changes {
        Changes(
            repo: "cloud-swe",
            scope: Open(.branch),
            base: .init(ref: "origin/main", sha: "9f2c1e7a4b8d"),
            head: "3a71d05c9e42",
            files: [
                FileChange(
                    path: CodeViewerSamples.proxyPath, oldPath: nil, status: Open(.modified),
                    added: 38, removed: 6, binary: false, patch: CodeViewerSamples.proxyPatch, patchTruncated: false
                ),
                FileChange(
                    path: CodeViewerSamples.testPath, oldPath: nil, status: Open(.added),
                    added: 44, removed: 0, binary: false, patch: CodeViewerSamples.testPatch, patchTruncated: false
                ),
                FileChange(
                    path: CodeViewerSamples.docsPath, oldPath: nil, status: Open(.modified),
                    added: 4, removed: 6, binary: false, patch: CodeViewerSamples.docsPatch, patchTruncated: false
                ),
            ],
            totals: .init(files: 3, added: 86, removed: 12),
            truncated: false
        )
    }

    private static var cutShortChanges: Changes {
        Changes(
            repo: "cloud-swe",
            scope: Open(.branch),
            base: .init(ref: "origin/main", sha: "9f2c1e7a4b8d"),
            head: "3a71d05c9e42",
            files: [
                FileChange(
                    path: CodeViewerSamples.proxyPath, oldPath: nil, status: Open(.modified),
                    added: 38, removed: 6, binary: false, patch: CodeViewerSamples.proxyPatch, patchTruncated: true
                ),
                FileChange(
                    path: CodeViewerSamples.testPath, oldPath: nil, status: Open(.added),
                    added: 44, removed: 0, binary: false, patch: nil, patchTruncated: false
                ),
                FileChange(
                    path: "docs/architecture.png", oldPath: nil, status: Open(.added),
                    added: nil, removed: nil, binary: true, patch: nil, patchTruncated: false
                ),
            ],
            totals: .init(files: 1_000, added: 24_310, removed: 9_877),
            truncated: true
        )
    }

    private static var emptyChanges: Changes {
        Changes(
            repo: "cloud-swe",
            scope: Open(.branch),
            base: .init(ref: "origin/main", sha: "9f2c1e7a4b8d"),
            head: "3a71d05c9e42",
            files: [],
            totals: .init(files: 0, added: 0, removed: 0),
            truncated: false
        )
    }
}

private struct ChangesSample: View {
    @State private var model: ChangesModel

    init(
        state: SampleState,
        workspaceState: Workspace.State = .running,
        initialCollapsed: Set<String> = [],
        prepare: (SampleService) -> Void = { _ in }
    ) {
        let service = SampleService(state)
        prepare(service)
        _model = State(
            initialValue: ChangesModel(
                sessionID: SampleState.retryChat.id,
                service: service,
                workspaceState: workspaceState,
                repos: SampleState.retryChat.repos,
                initialCollapsed: initialCollapsed
            )
        )
    }

    var body: some View {
        ChangesScreen(model: model)
    }
}

/// 18b Compare, presented in a real sheet over a plain background so its detents and glass are real.
private struct CompareSample: View {
    @State private var model: ChangesModel

    init(state: SampleState) {
        let service = SampleService(state)
        _model = State(
            initialValue: ChangesModel(
                sessionID: SampleState.retryChat.id,
                service: service,
                workspaceState: .running,
                repos: SampleState.retryChat.repos
            )
        )
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .task { await model.loadRefsIfNeeded() }
            .sheet(isPresented: .constant(true)) {
                CompareSheet(model: model, onDismiss: {})
            }
    }
}
#endif
