import Foundation
import Observation

/// One folder of the sandbox and the search over every file name in it. The folder is read on open and on pull to
/// refresh; a search is sent after typing pauses. Nothing is read on a timer.
@Observable
final class FilesModel {
    /// The folder, relative to the workspace root. Empty is the root.
    let path: String
    let folder: SandboxRead<DirectoryListing>
    /// What the search field holds.
    var text: String
    /// The newest search sent, or nil while the field is empty.
    private(set) var search: SandboxRead<FileSearchResult>?

    static let debounce: Duration = .milliseconds(300)

    private let service: any CloudService
    private let session: SessionID
    private let sleep: (Duration) async throws -> Void

    init(
        service: any CloudService, session: SessionID, path: String?, text: String = "",
        sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        let path = path ?? ""
        self.path = path
        self.service = service
        self.session = session
        self.text = text
        self.sleep = sleep
        folder = SandboxRead { try await service.files(in: session, path: path) }
    }

    /// The text as it is sent: trimmed, and cut to what the server accepts.
    var query: String {
        String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(FileLimits.query))
    }

    var isSearching: Bool { !query.isEmpty }

    /// Reads the folder the first time the screen shows it. Coming back to it reads nothing.
    func open() async {
        if folder.value == nil { await folder.load() }
    }

    /// Pull to refresh: the search when one is showing, otherwise the folder.
    func refresh() async {
        if isSearching, let search { await search.load() } else { await folder.load() }
    }

    /// Run for each new `query`, after cancelling the run for the one before. An empty field drops the results at once,
    /// and a query already answered, as when the screen comes back, is not sent again.
    func queryChanged() async {
        let query = query
        guard !query.isEmpty else {
            search = nil
            return
        }
        if let search, search.value?.query == query, search.failure == nil { return }
        do { try await sleep(Self.debounce) } catch { return }
        let read = SandboxRead { [service, session] in
            try await service.searchFiles(in: session, for: query)
        }
        search = read
        await read.load()
    }
}

nonisolated extension FileEntry {
    /// The folder that holds it, relative to the workspace root: `server/src/git` for `server/src/git/proxy.ts`.
    var folderPath: String { (path as NSString).deletingLastPathComponent }

    /// A folder opens as a folder; a file, a link or anything else opens in the file view.
    var opensAsFolder: Bool { kind.known == .directory }
}
