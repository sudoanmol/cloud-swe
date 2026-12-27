#if DEBUG
import SwiftUI

extension GalleryCatalog {
    static var files: [GalleryEntry] {
        [
            filesEntry(),
            filesEntry("folder", path: "cloud-swe/server/src/git"),
            filesEntry("search", query: "ts"),
            filesEntry("waking", workspace: .stopped) { $0.holdNext(.files) },
            filesEntry("cut-short") { service in
                service.update { $0.directories["cloud-swe"] = Sample.directory(truncated: true) }
            },
            filesEntry("failed") { $0.onEvery(.files, .fail(.refusal(.sandboxUnreachable))) },
            filesEntry("loading") { $0.holdNext(.files) },
            filesEntry("deleted", workspace: .deleted) { $0.onEvery(.files, .fail(.refusal(.sandboxDeleted))) },
            filesEntry("no-starts", workspace: .stopped) { $0.onEvery(.files, .fail(.refusal(.sandboxNoStarts))) },
            filesEntry("limit", workspace: .stopped) { $0.onEvery(.files, .fail(.refusal(.sandboxLimitReached))) },
            filesEntry("empty", path: "cloud-swe/docs") { service in
                service.update { $0.directories["cloud-swe/docs"] = Sample.directory("cloud-swe/docs", entries: []) }
            },
            filesEntry("no-results", query: "webhook"),
            fileEntry(),
            fileEntry("line-range", lines: 42...46),
            fileEntry("wrap", lines: 42...46, wrap: true),
            fileEntry("long", kind: .text(longSource), lines: 1_500...1_504, wrap: true),
            fileEntry(
                "too-large", path: "cloud-swe/server/test/fixtures/seed-data.json",
                kind: .tooLarge(limit: FileLimits.textBytes)),
            fileEntry("binary", path: "cloud-swe/docs/architecture.png", kind: .binary, size: 214 * 1024),
            fileEntry("waking", workspace: .stopped) { $0.holdNext(.fileContent) },
            fileEntry("loading") { $0.holdNext(.fileContent) },
            fileEntry("failed", path: "cloud-swe/server/src/git/missing.ts"),
        ]
    }

    private static func filesEntry(
        _ state: String = "default", path: String = "cloud-swe", query: String = "",
        workspace: Workspace.State = .running, prepare: @escaping (SampleService) -> Void = { _ in }
    ) -> GalleryEntry {
        GalleryEntry("files", state: state) {
            let service = SampleService(.chats)
            let _ = prepare(service)
            PushedSample {
                FilesScreen(
                    service: service, session: SampleState.retryChat.id, path: path, workspace: workspace,
                    query: query)
            }
        }
    }

    private static func fileEntry(
        _ state: String = "default", path: String = "cloud-swe/server/src/git/proxy.ts",
        kind: FileContent.Kind? = nil, size: Int? = nil, lines: ClosedRange<Int>? = nil, wrap: Bool = false,
        workspace: Workspace.State = .running, prepare: @escaping (SampleService) -> Void = { _ in }
    ) -> GalleryEntry {
        GalleryEntry("file-view", state: state) {
            let service = SampleService(.chats)
            let _ = kind.map { kind in
                service.update { $0.files[path] = Sample.fileContent(path, kind: kind, size: size) }
            }
            let _ = prepare(service)
            PushedSample {
                FileViewScreen(
                    service: service, session: SampleState.retryChat.id, path: path, lines: lines,
                    workspace: workspace, wrap: wrap)
            }
        }
    }

    /// 2,000 lines, to check that scrolling stays smooth.
    private static var longSource: String {
        (1...400).map { n in
            """
            export function step\(n)(input: number): number {
              const next = input * \(n) + 1 // a comment that runs a little long, to test sideways scrolling
              return next > 1_000 ? next % 1_000 : next
            }

            """
        }.joined()
    }
}
#endif
