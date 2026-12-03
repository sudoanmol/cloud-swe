import Foundation

/// `CHANGES_LIMITS`.
nonisolated enum ChangesLimits {
    static let files = 1000
    /// Every patch together; past it one patch is cut and the later ones are null.
    static let patchBytes = 2_000_000
    static let refs = 500
    static let commits = 50
}

/// What a changes read compares. Responses read it through `Open`.
nonisolated enum ChangesScope: String, Hashable, Sendable, Codable, CaseIterable {
    /// Everything the checkout holds that the base doesn't, uncommitted and untracked files included.
    case branch
    /// The working tree against the last commit.
    case uncommitted
    /// One commit against its first parent.
    case commit
}

nonisolated enum FileChangeStatus: String, Hashable, Sendable, Codable, CaseIterable {
    case added, modified, deleted, renamed, copied
    case typeChanged = "type_changed"
    case unmerged
}

/// One changed file.
nonisolated struct FileChange: Hashable, Sendable, Codable, Identifiable {
    let path: String
    /// Where a renamed or copied file came from.
    let oldPath: String?
    let status: Open<FileChangeStatus>
    /// Null for a binary file.
    let added: Int?
    let removed: Int?
    let binary: Bool
    /// The unified diff. Null when patches weren't asked for, past the byte limit, or for a path Git quotes; on a
    /// truncated answer a null patch means left out, not empty.
    let patch: String?
    let patchTruncated: Bool

    var id: String { path }
}

/// `GET /v1/sessions/:sessionId/changes`.
nonisolated struct Changes: Hashable, Sendable, Codable {
    /// What the scope compared against: the base ref (null for `uncommitted`'s `HEAD` or a commit's parent) and its SHA.
    struct Base: Hashable, Sendable, Codable {
        let ref: String?
        let sha: String
    }

    struct Totals: Hashable, Sendable, Codable {
        let files: Int
        let added: Int
        let removed: Int
    }

    let repo: String
    let scope: Open<ChangesScope>
    /// Null for a root commit.
    let base: Base?
    /// Null in a repository without commits.
    let head: String?
    let files: [FileChange]
    /// Over every file read; only a lower bound when `truncated`.
    let totals: Totals
    let truncated: Bool
}

/// `GET …/changes/refs`: branches and recent commits for the compare picker.
nonisolated struct GitRefs: Hashable, Sendable, Codable {
    struct Head: Hashable, Sendable, Codable {
        /// Null on a detached HEAD.
        let branch: String?
        /// Null before the first commit.
        let sha: String?
    }

    struct Ref: Hashable, Sendable, Codable, Identifiable {
        let name: String
        let remote: Bool
        let sha: String

        var id: String { name }
    }

    struct Commit: Hashable, Sendable, Codable, Identifiable {
        let sha: String
        let subject: String
        let author: String
        let committedAt: Date

        var id: String { sha }
    }

    let repo: String
    let head: Head
    /// What `branch` compares against without a base, such as `origin/main`.
    let defaultBase: String?
    let refs: [Ref]
    /// Newest first.
    let commits: [Commit]
}

/// `GET /v1/sessions/:sessionId/changes`. Without `repo`, the base repository. `patches: false` is the cheap call
/// for a summary row.
nonisolated struct ChangesQuery: Hashable, Sendable {
    enum Scope: Hashable, Sendable {
        /// Against `base`, or the remote's default branch when nil.
        case branch(base: String? = nil)
        case uncommitted
        case commit(sha: String)
    }

    var repo: String?
    var scope: Scope = .branch()
    var patches = true

    var queryItems: [URLQueryItem] {
        var items: [URLQueryItem] = []
        if let repo { items.append(URLQueryItem(name: "repo", value: repo)) }
        switch scope {
        case .branch(let base):
            items.append(URLQueryItem(name: "scope", value: ChangesScope.branch.rawValue))
            if let base { items.append(URLQueryItem(name: "base", value: base)) }
        case .uncommitted:
            items.append(URLQueryItem(name: "scope", value: ChangesScope.uncommitted.rawValue))
        case .commit(let sha):
            items.append(URLQueryItem(name: "scope", value: ChangesScope.commit.rawValue))
            items.append(URLQueryItem(name: "commit", value: sha))
        }
        if !patches { items.append(URLQueryItem(name: "patches", value: "false")) }
        return items
    }
}

/// `GET …/changes/refs`. Without `repo`, the base repository.
nonisolated struct RefsQuery: Hashable, Sendable {
    var repo: String?

    var queryItems: [URLQueryItem] {
        repo.map { [URLQueryItem(name: "repo", value: $0)] } ?? []
    }
}
