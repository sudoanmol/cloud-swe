import Foundation

/// `FILE_LIMITS`.
nonisolated enum FileLimits {
    /// A search returns at most this many matches.
    static let matches = 200
    static let query = 200
    /// A larger file is answered as `too_large`, without its text.
    static let textBytes = 1_048_576
}

/// A file or folder in the sandbox's workspace. `path` is relative to the workspace root (`src/index.ts`).
nonisolated struct FileEntry: Hashable, Sendable, Decodable, Identifiable {
    enum Kind: String, Hashable, Sendable, Decodable {
        case file, directory, symlink, other
    }

    let name: String
    let path: String
    let kind: Open<Kind>
    /// In bytes; a directory's own size as the file system reports it.
    let size: Int

    var id: String { path }
}

/// `GET /v1/sessions/:sessionId/files?path=`: one folder, directories first, then by name.
nonisolated struct DirectoryListing: Hashable, Sendable, Decodable {
    let path: String
    let entries: [FileEntry]
    let truncated: Bool
}

/// `GET …/files/search?query=`: names holding the query, shortest path first.
nonisolated struct FileSearchResult: Hashable, Sendable, Decodable {
    let query: String
    let matches: [FileEntry]
    let truncated: Bool
}

/// `GET …/files/content?path=`: the whole text, or why there is none.
nonisolated struct FileContent: Hashable, Sendable, Decodable {
    let path: String
    let size: Int
    let kind: Kind

    enum Kind: Hashable, Sendable {
        case text(String)
        /// Not UTF-8 text. No bytes are sent.
        case binary
        /// Over `limit` bytes. No bytes are sent.
        case tooLarge(limit: Int)
        case unknown(String)
    }

    private enum CodingKeys: CodingKey { case kind, path, size, text, limit }
}

nonisolated extension FileContent {
    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = try container.decode(String.self, forKey: .path)
        size = try container.decode(Int.self, forKey: .size)
        switch try container.decode(String.self, forKey: .kind) {
        case "text": kind = .text(try container.decode(String.self, forKey: .text))
        case "binary": kind = .binary
        case "too_large": kind = .tooLarge(limit: try container.decode(Int.self, forKey: .limit))
        case let tag: kind = .unknown(tag)
        }
    }
}
