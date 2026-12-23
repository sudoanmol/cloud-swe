import Foundation

nonisolated enum ChangesLimits {
    static let files = 1000
}

/// What a changes read compares. Responses read it through `Open`.
nonisolated enum ChangesScope: String, Hashable, Sendable, Decodable {
    /// Everything the checkout holds that the base doesn't, uncommitted and untracked files included.
    case branch
    /// The working tree against the last commit.
    case uncommitted
    /// One commit against its first parent.
    case commit
}

nonisolated enum FileChangeStatus: String, Hashable, Sendable, Decodable {
    case added, modified, deleted, renamed, copied
    case typeChanged = "type_changed"
    case unmerged
}

/// One changed file.
nonisolated struct FileChange: Hashable, Sendable, Decodable, Identifiable {
    let path: String
    let status: Open<FileChangeStatus>
    /// Null for a binary file.
    let added: Int?
    let removed: Int?
    let binary: Bool
    /// The unified diff. Null when patches weren't asked for, past the byte limit, or for a path Git quotes; on a
    /// truncated answer a null patch means left out, not empty.
    var patch: String?
    var patchTruncated: Bool

    var id: String { path }
}

/// `GET /v1/sessions/:sessionId/changes`.
nonisolated struct Changes: Hashable, Sendable, Decodable {
    /// What the scope compared against: the base ref (null for `uncommitted`'s `HEAD` or a commit's parent) and its SHA.
    struct Base: Hashable, Sendable, Decodable {
        let ref: String?
        let sha: String
    }

    struct Totals: Hashable, Sendable, Decodable {
        let files: Int
        let added: Int
        let removed: Int
    }

    let repo: String
    var scope: Open<ChangesScope>
    /// Null for a root commit.
    let base: Base?
    /// Null in a repository without commits.
    let head: String?
    var files: [FileChange]
    /// Over every file read; only a lower bound when `truncated`.
    let totals: Totals
    let truncated: Bool
}

/// `GET …/changes/refs`: branches and recent commits for the compare picker.
nonisolated struct GitRefs: Hashable, Sendable, Decodable {
    struct Head: Hashable, Sendable, Decodable {
        /// Null on a detached HEAD.
        let branch: String?
        /// Null before the first commit.
        let sha: String?
    }

    struct Ref: Hashable, Sendable, Decodable, Identifiable {
        let name: String
        let remote: Bool
        let sha: String

        var id: String { name }
    }

    struct Commit: Hashable, Sendable, Decodable, Identifiable {
        let sha: String
        let subject: String
        let author: String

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

    var parameters: KeyValuePairs<String, String?> {
        let (name, base, commit): (ChangesScope, String?, String?) =
            switch scope {
            case .branch(let base): (.branch, base, nil)
            case .uncommitted: (.uncommitted, nil, nil)
            case .commit(let sha): (.commit, nil, sha)
            }
        return ["repo": repo, "scope": name.rawValue, "base": base, "commit": commit, "patches": patches ? nil : "false"]
    }
}
