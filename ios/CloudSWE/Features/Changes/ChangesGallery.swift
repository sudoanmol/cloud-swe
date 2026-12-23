#if DEBUG
import SwiftUI

extension GalleryCatalog {
    static var changes: [GalleryEntry] {
        [
            changesEntry { $1.collapsed = ["server/test/proxy.test.ts", "docs/architecture.md"] },
            changesEntry("waking", workspace: .stopped) { service, _ in service.holdReads() },
            changesEntry("cut-short", ChangesSamples.cutShort),
            // A diff cut part-way, a pure rename and a binary file.
            changesEntry("file-kinds", ChangesSamples.fileKinds),
            changesEntry("empty", Sample.changes(files: [])),
            changesEntry("deleted", workspace: .deleted) { service, _ in service.refuseReads(.sandboxDeleted) },
            changesEntry("limit", workspace: .stopped) { service, _ in service.refuseReads(.sandboxLimitReached) },
            changesEntry("loading") { service, _ in service.holdReads() },
            changesEntry("failed") { service, _ in service.refuseReads(.sandboxUnreachable) },
            // A pull to refresh that got no answer: the diff stays.
            changesEntry("refresh-failed") { service, model in
                await model.loadMissing()
                service.onNext(.changes, .fail(.noAnswer))
                await model.refresh()
            },
            // More diff than the screen holds, cut short. Pulling to refresh brings one file more.
            changesEntry("long", ChangesSamples.long(files: 12)) { service, model in
                await model.loadMissing()
                service.update { $0.changes = ChangesSamples.long(files: 13) }
            },
            changesEntry("repositories", repos: [Sample.repo(), ChangesSamples.secondRepo]),
            compareEntry(),
            compareEntry("commits", page: .commits),
            compareEntry("loading") { service, _ in service.holdReads() },
            compareEntry("failed") { service, _ in service.refuseReads(.sandboxUnreachable) },
        ]
    }

    private typealias Prepare = (SampleService, ChangesModel) async -> Void

    private static func changesEntry(
        _ state: String = "default", _ changes: Changes = Sample.changes(), workspace: Workspace.State = .running,
        repos: [Repo] = [Sample.repo()], prepare: @escaping Prepare = { _, _ in }
    ) -> GalleryEntry {
        GalleryEntry("changes", state: state) {
            let session = Sample.session(workspace: workspace, repos: repos)
            let service = service(session, changes)
            let model = ChangesModel(session: session, service: service)
            PushedSample {
                PreparedSample(prepare: { await prepare(service, model) }) {
                    ChangesScreen(session: session, model: model)
                }
            }
        }
    }

    private static func compareEntry(
        _ state: String = "default", page: CompareSheet.Page = .comparisons, prepare: @escaping Prepare = { _, _ in }
    ) -> GalleryEntry {
        GalleryEntry("compare", state: state) {
            let session = Sample.session(workspace: .running)
            let service = service(session, Sample.changes())
            let model = ChangesModel(session: session, service: service)
            SheetSample {
                CompareSheet(model: model, repo: session.repos.first, page: page)
            }
            .task {
                await prepare(service, model)
                await model.loadMissing()
            }
        }
    }

    private static func service(_ session: Session, _ changes: Changes) -> SampleService {
        var state = SampleState.chats
        state.store(session)
        state.changes = changes
        return SampleService(state)
    }
}

enum ChangesSamples {
    static let secondRepo = Sample.repo(url: "https://github.com/sudoanmol/bubbles", base: false)

    /// More files than the server lists, one patch left out and a binary file.
    static let cutShort = Sample.changes(
        files: [
            Sample.fileChange(),
            Sample.fileChange("server/test/proxy.test.ts", status: .added, added: 44, removed: 0, patch: nil),
            Sample.fileChange("docs/architecture.png", status: .added, added: nil, removed: nil, patch: nil),
        ],
        totals: .init(files: 1_000, added: 24_310, removed: 9_877), truncated: true)

    static let fileKinds = Sample.changes(files: [
        Sample.fileChange(patchTruncated: true),
        Sample.fileChange(
            "src/session.ts", status: .renamed, added: 0, removed: 0,
            patch: """
                diff --git a/src/auth.ts b/src/session.ts
                similarity index 100%
                rename from src/auth.ts
                rename to src/session.ts

                """),
        Sample.fileChange("docs/architecture.png", status: .added, added: nil, removed: nil, patch: nil),
    ])

    /// Many files with their diffs, the last patches cut.
    static func long(files count: Int) -> Changes {
        let files = (1...count).map { number in
            let path = "server/src/git/proxy-\(number).ts"
            return Sample.fileChange(path, patch: Sample.proxyPatch.replacing("server/src/git/proxy.ts", with: path))
        }
        return Sample.changes(files: files, truncated: true)
    }
}

nonisolated extension SampleService {
    /// Leaves both of Changes' reads on their way.
    fileprivate func holdReads() {
        holdNext(.changes)
        holdNext(.gitRefs)
    }

    fileprivate func refuseReads(_ code: ApiErrorCode) {
        onEvery(.changes, .fail(.refusal(code)))
        onEvery(.gitRefs, .fail(.refusal(code)))
    }
}
#endif
