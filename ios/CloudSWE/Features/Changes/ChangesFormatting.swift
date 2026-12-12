import Foundation

/// The words on Changes and Compare, and what they read out of the server's answers.
nonisolated enum ChangesFormatting {
    /// The notes the code viewer puts in a file's header, in the app's words.
    static var diffStrings: CodeViewerPayload.Strings {
        var strings = CodeViewerPayload.Strings.standard
        strings.notShown = String(localized: "Diff not shown")
        return strings
    }

    static func shortSHA(_ sha: String) -> String {
        String(sha.prefix(7))
    }

    static func scopeTitle(_ scope: ChangesQuery.Scope) -> String {
        switch scope {
        case .branch: "Changes"
        case .uncommitted: "Uncommitted"
        case .commit: "Commit"
        }
    }

    static func emptyTitle(_ scope: ChangesQuery.Scope) -> String {
        switch scope {
        case .branch: "No changes yet"
        case .uncommitted: "No uncommitted changes"
        case .commit: "No changes in this commit"
        }
    }

    /// The headline when the server can't find what the screen asked for: no repository in the chat yet, or a branch or
    /// commit that isn't in it.
    static func missingTitle(_ error: ServiceError) -> String {
        error.code == .refNotFound ? "That branch isn’t there" : "No repository yet"
    }

    /// What the chip beside the scope chip says, on screen and to VoiceOver.
    struct Sides: Equatable {
        let shown: String
        let spoken: String
    }

    /// The branch and what it is compared with, or the one commit. Nil for uncommitted work, and until the server has
    /// named both sides.
    static func sides(_ scope: ChangesQuery.Scope, changes: Changes?, refs: GitRefs?) -> Sides? {
        switch scope {
        case .branch(let chosen):
            guard let base = chosen ?? changes?.base?.ref ?? refs?.defaultBase,
                let head = refs?.head.branch ?? refs?.head.sha.map(shortSHA)
            else { return nil }
            return Sides(shown: "\(head) → \(base)", spoken: "\(head) compared with \(base)")
        case .uncommitted:
            return nil
        case .commit(let sha):
            return Sides(shown: shortSHA(sha), spoken: "Commit \(shortSHA(sha))")
        }
    }

    /// The line under a list the server cut short. It lists at most `ChangesLimits.files` files; with every file
    /// listed, what it cut is their patches or Git's answer.
    static func truncationNote(_ changes: Changes) -> String? {
        guard changes.truncated else { return nil }
        guard changes.totals.files > changes.files.count else { return "Showing the first part of the changes." }
        return "Showing the first \(ChangesLimits.files.formatted()) changed files."
    }

    /// True when the code viewer draws lines for the file, which it can then fold away.
    static func hasHunks(_ file: FileChange) -> Bool {
        !file.binary && file.patch?.contains("\n@@ ") == true
    }

    /// The repository a query names; nil names the base one.
    static func repo(_ path: String?, in repos: [Repo]) -> Repo? {
        repos.first { path == nil ? $0.base : $0.path == path }
    }

    /// The branches whose name holds the search, the default base first.
    static func branches(_ refs: GitRefs, matching search: String) -> [GitRefs.Ref] {
        let needle = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let found = needle.isEmpty ? refs.refs : refs.refs.filter { $0.name.localizedStandardContains(needle) }
        return found.filter { $0.name == refs.defaultBase } + found.filter { $0.name != refs.defaultBase }
    }

    /// Where a branch lives: the sandbox's own checkout, or the remote it follows.
    static func source(of ref: GitRefs.Ref, in repo: Repo?) -> String {
        guard ref.remote else { return "in the sandbox" }
        return repo?.url.hasPrefix("https://github.com/") == false ? "on the remote" : "on GitHub"
    }
}

nonisolated extension CodeDiffFile {
    init(_ file: FileChange) {
        self.init(
            path: file.path, oldPath: file.oldPath, status: file.status.rawValue, added: file.added,
            removed: file.removed, binary: file.binary, patch: file.patch, patchTruncated: file.patchTruncated)
    }
}
