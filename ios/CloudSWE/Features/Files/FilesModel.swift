import Foundation
import Observation

/// One folder of the sandbox (19) and the search over every file name in it. The folder is read on open and on pull to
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
    private(set) var searchedQuery: String?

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
        folder = SandboxRead { try await service.files(in: session, FilePathQuery(path: path)) }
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
            searchedQuery = nil
            return
        }
        if searchedQuery == query, let search, search.value != nil, search.failure == nil { return }
        do { try await sleep(Self.debounce) } catch { return }
        let read = SandboxRead { [service, session] in
            try await service.searchFiles(in: session, FileSearchQuery(query: query))
        }
        search = read
        searchedQuery = query
        await read.load()
    }
}

nonisolated extension FileEntry {
    /// The folder that holds it, relative to the workspace root: `server/src/git` for `server/src/git/proxy.ts`.
    var folderPath: String { FilePaths.folder(of: path) }

    /// A folder opens as a folder; a file, a link or anything else opens in the file view.
    var opensAsFolder: Bool { kind.known == .directory }
}

nonisolated enum FilePaths {
    static func folder(of path: String) -> String {
        guard let slash = path.lastIndex(of: "/") else { return "" }
        return String(path[..<slash])
    }

    static func name(of path: String) -> String {
        guard let slash = path.lastIndex(of: "/") else { return path }
        return String(path[path.index(after: slash)...])
    }
}
