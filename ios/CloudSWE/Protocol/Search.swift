import Foundation

/// `SEARCH_LIMITS`.
nonisolated enum SearchLimits {
    /// A query holds at most this many characters and `terms` words.
    static let query = 200
    static let terms = 10
    /// A snippet holds at most this many characters, ellipses included.
    static let snippet = 120
}

/// Where a search result matched: its title, its repository, or its preview with a snippet.
nonisolated enum SessionMatch: Hashable, Sendable, Codable {
    case title
    case repo
    /// A stretch of the preview around the first word found, with `…` where it was cut.
    case preview(snippet: String)
    case unknown(UnknownVariant)

    private enum CodingKeys: String, CodingKey { case field, snippet }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let field = try container.decode(String.self, forKey: .field)
        switch field {
        case "title": self = .title
        case "repo": self = .repo
        case "preview": self = .preview(snippet: try container.decode(String.self, forKey: .snippet))
        default: self = .unknown(try UnknownVariant(from: decoder, tag: field))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = self { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .title:
            try container.encode("title", forKey: .field)
        case .repo:
            try container.encode("repo", forKey: .field)
        case .preview(let snippet):
            try container.encode("preview", forKey: .field)
            try container.encode(snippet, forKey: .snippet)
        case .unknown:
            break
        }
    }
}

/// `GET /v1/sessions/search`: newest `updatedAt` first, archived sessions mixed in (their `archivedAt` is set).
nonisolated struct SearchSessionsResponse: Hashable, Sendable, Codable {
    struct Result: Hashable, Sendable, Codable {
        let session: SessionSummary
        let match: SessionMatch
    }

    let results: [Result]
    let nextCursor: Cursor?
}

/// `GET /v1/sessions/search?query=`: every word must appear in the title, base repository or preview.
nonisolated struct SearchSessionsQuery: Hashable, Sendable {
    var query: String
    var cursor: Cursor?
    var limit: Int?

    var queryItems: [URLQueryItem] {
        [URLQueryItem(name: "query", value: query)] + PageQuery(cursor: cursor, limit: limit).queryItems
    }
}
