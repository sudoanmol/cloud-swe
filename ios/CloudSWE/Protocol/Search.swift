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
nonisolated enum SessionMatch: Hashable, Sendable, Decodable {
    case title
    case repo
    /// A stretch of the preview around the first word found, with `…` where it was cut.
    case preview(snippet: String)
    case unknown(String)

    private enum CodingKeys: CodingKey { case field, snippet }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .field) {
        case "title": self = .title
        case "repo": self = .repo
        case "preview": self = .preview(snippet: try container.decode(String.self, forKey: .snippet))
        case let field: self = .unknown(field)
        }
    }
}

/// `GET /v1/sessions/search`: newest `updatedAt` first, archived sessions mixed in (their `archivedAt` is set).
nonisolated struct SearchSessionsResponse: Hashable, Sendable, Decodable {
    struct Result: Hashable, Sendable, Decodable {
        var session: SessionSummary
        let match: SessionMatch
    }

    let results: [Result]
    let nextCursor: Cursor?
}
