import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns: Changes, the Compare sheet and their states.
    static var changes: [GalleryEntry] {
        #if DEBUG
        changesScreens + compareSheets
        #else
        []
        #endif
    }
}

#if DEBUG
extension GalleryCatalog {
    private static var changesScreens: [GalleryEntry] {
        [
            GalleryEntry("changes", artboard: "18 Changes") {
                ChangesEntry(ChangesWorld { _, model in
                    model.collapsed = [CodeViewerSamples.testPath, CodeViewerSamples.docsPath]
                })
            },
            GalleryEntry("changes", state: "waking", artboard: "18c Changes waking") {
                ChangesEntry(ChangesWorld(workspace: .stopped) { service, _ in
                    _ = service.holdNext(.changes)
                    _ = service.holdNext(.gitRefs)
                })
            },
            GalleryEntry("changes", state: "cut-short", artboard: "18d Changes cut short") {
                ChangesEntry(ChangesWorld(changes: ChangesSamples.cutShort))
            },
            GalleryEntry("changes", state: "empty", artboard: "18e No changes") {
                ChangesEntry(ChangesWorld(changes: ChangesSamples.changes(files: [])))
            },
            GalleryEntry("changes", state: "deleted", artboard: "18f Sandbox deleted") {
                ChangesEntry(ChangesWorld(workspace: .deleted) { service, _ in service.refuseReads(.sandboxDeleted) })
            },
            GalleryEntry("changes", state: "limit", artboard: "18g Wake blocked by limit") {
                ChangesEntry(ChangesWorld(workspace: .stopped) { service, _ in
                    service.refuseReads(.sandboxLimitReached)
                })
            },
            GalleryEntry("changes", state: "loading", artboard: "not drawn") {
                ChangesEntry(ChangesWorld { service, _ in
                    _ = service.holdNext(.changes)
                    _ = service.holdNext(.gitRefs)
                })
            },
            GalleryEntry("changes", state: "failed", artboard: "not drawn") {
                ChangesEntry(ChangesWorld { service, _ in service.refuseReads(.sandboxUnreachable) })
            },
            // A pull to refresh that got no answer: the diff stays.
            GalleryEntry("changes", state: "refresh-failed", artboard: "not drawn") {
                ChangesEntry(ChangesWorld()) { world in
                    await world.model.loadMissing()
                    world.service.onNext(.changes, .fail(.noAnswer))
                    await world.model.refresh()
                }
            },
            // More diff than the screen holds, cut short. Pulling to refresh brings one file more.
            GalleryEntry("changes", state: "long", artboard: "not drawn") {
                ChangesEntry(ChangesWorld(changes: ChangesSamples.long(files: 12))) { world in
                    await world.model.loadMissing()
                    world.service.update { $0.changes = ChangesSamples.long(files: 13) }
                }
            },
            GalleryEntry("changes", state: "repositories", artboard: "not drawn") {
                ChangesEntry(ChangesWorld(repos: [Sample.repo(), ChangesSamples.secondRepo]))
            },
        ]
    }

    private static var compareSheets: [GalleryEntry] {
        [
            GalleryEntry("compare", artboard: "18b Compare") { CompareEntry(ChangesWorld()) },
            GalleryEntry("compare", state: "commits", artboard: "not drawn") {
                CompareEntry(ChangesWorld(), page: .commits)
            },
            GalleryEntry("compare", state: "loading", artboard: "not drawn") {
                CompareEntry(ChangesWorld { service, _ in _ = service.holdNext(.gitRefs) })
            },
            GalleryEntry("compare", state: "failed", artboard: "not drawn") {
                CompareEntry(ChangesWorld { service, _ in service.refuseReads(.sandboxUnreachable) })
            },
        ]
    }
}

/// The sample chat of the board's Changes screens, its service and the model on it.
private struct ChangesWorld {
    let service: SampleService
    let session: Session
    let model: ChangesModel

    init(
        changes: Changes = ChangesSamples.board, workspace: Workspace.State = .running,
        repos: [Repo] = [Sample.repo()], prepare: (SampleService, ChangesModel) -> Void = { _, _ in }
    ) {
        session = Sample.session(workspace: workspace, repos: repos)
        var state = SampleState.chats
        state.store(session)
        state.changes = changes
        state.refs = Sample.gitRefs()
        service = SampleService(state)
        model = ChangesModel(session: session, service: service)
        prepare(service, model)
    }
}

/// The screen pushed on a stack, as the app shows it, so the bar and its back button are real. `before` runs first,
/// for a state that takes a read or two to reach.
private struct ChangesEntry: View {
    @State private var world: ChangesWorld
    @State private var isReady: Bool
    @State private var path = [0]
    private let before: ((ChangesWorld) async -> Void)?

    init(_ world: ChangesWorld, before: ((ChangesWorld) async -> Void)? = nil) {
        _world = State(initialValue: world)
        _isReady = State(initialValue: before == nil)
        self.before = before
    }

    var body: some View {
        NavigationStack(path: $path) {
            DSColor.background
                .ignoresSafeArea()
                .navigationDestination(for: Int.self) { _ in
                    if isReady {
                        ChangesScreen(session: world.session, model: world.model)
                    } else {
                        DSColor.background
                            .ignoresSafeArea()
                            .task {
                                await before?(world)
                                isReady = true
                            }
                    }
                }
        }
    }
}

/// The Compare sheet in a real sheet over a plain background.
private struct CompareEntry: View {
    @State private var world: ChangesWorld
    private let page: CompareSheet.Page

    init(_ world: ChangesWorld, page: CompareSheet.Page = .comparisons) {
        _world = State(initialValue: world)
        self.page = page
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .task { await world.model.loadMissing() }
            .sheet(isPresented: .constant(true)) {
                CompareSheet(model: world.model, repo: world.session.repos.first, page: page)
            }
    }
}

extension SampleService {
    /// Every read Changes makes is refused the same way.
    fileprivate nonisolated func refuseReads(_ code: ApiErrorCode) {
        onEvery(.changes, .fail(.refusal(code)))
        onEvery(.gitRefs, .fail(.refusal(code)))
    }
}
#endif
