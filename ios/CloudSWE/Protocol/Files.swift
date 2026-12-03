import Foundation

/// `FILE_LIMITS`.
nonisolated enum FileLimits {
    /// A directory lists at most this many entries; `truncated` says there were more.
    static let entries = 1000
    /// A search returns at most this many matches.
    static let matches = 200
    static let query = 200
    /// A larger file is answered as `too_large`, without its text.
    static let textBytes = 1_048_576
}

/// A file or folder in the sandbox's workspace. `path` is relative to the workspace root (`src/index.ts`).
nonisolated struct FileEntry: Hashable, Sendable, Codable, Identifiable {
    enum Kind: String, Hashable, Sendable, Codable, CaseIterable {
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
nonisolated struct DirectoryListing: Hashable, Sendable, Codable {
    let path: String
    let entries: [FileEntry]
    let truncated: Bool
}

/// `GET …/files/search?query=`: names holding the query, shortest path first.
nonisolated struct FileSearchResult: Hashable, Sendable, Codable {
    let query: String
    let matches: [FileEntry]
    let truncated: Bool
}

/// `GET …/files/content?path=`: the whole text, or why there is none.
nonisolated struct FileContent: Hashable, Sendable, Codable {
    let path: String
    let size: Int
    let kind: Kind

    enum Kind: Hashable, Sendable {
        case text(String)
        /// Not UTF-8 text. No bytes are sent.
        case binary
        /// Over `limit` bytes. No bytes are sent.
        case tooLarge(limit: Int)
        case unknown(UnknownVariant)
    }

    private enum CodingKeys: String, CodingKey { case kind, path, size, text, limit }

    init(path: String, size: Int, kind: Kind) {
        self.path = path
        self.size = size
        self.kind = kind
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = try container.decode(String.self, forKey: .path)
        size = try container.decode(Int.self, forKey: .size)
        let tag = try container.decode(String.self, forKey: .kind)
        switch tag {
        case "text": kind = .text(try container.decode(String.self, forKey: .text))
        case "binary": kind = .binary
        case "too_large": kind = .tooLarge(limit: try container.decode(Int.self, forKey: .limit))
        default: kind = .unknown(try UnknownVariant(from: decoder, tag: tag))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = kind { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(path, forKey: .path)
        try container.encode(size, forKey: .size)
        switch kind {
        case .text(let text):
            try container.encode("text", forKey: .kind)
            try container.encode(text, forKey: .text)
        case .binary:
            try container.encode("binary", forKey: .kind)
        case .tooLarge(let limit):
            try container.encode("too_large", forKey: .kind)
            try container.encode(limit, forKey: .limit)
        case .unknown:
            break
        }
    }
}

/// `GET …/files?path=` and `GET …/files/content?path=`. The empty path is the workspace root.
nonisolated struct FilePathQuery: Hashable, Sendable {
    var path = ""

    var queryItems: [URLQueryItem] {
        path.isEmpty ? [] : [URLQueryItem(name: "path", value: path)]
    }
}

/// `GET …/files/search?query=`: names that hold the query, ignoring case.
nonisolated struct FileSearchQuery: Hashable, Sendable {
    var query: String

    var queryItems: [URLQueryItem] { [URLQueryItem(name: "query", value: query)] }
}
