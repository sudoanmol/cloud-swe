import Foundation

/// What the second chip beside the scope chip shows (`retry-429 → origin/main`, or a commit's short SHA).
nonisolated enum ComparisonChipLabel: Hashable, Sendable {
    case range(from: String, to: String)
    case single(String)

    var accessibilityText: String {
        switch self {
        case .range(let from, let to): "\(from) compared to \(to)"
        case .single(let value): value
        }
    }
}

/// Pure formatting and mapping helpers for Changes and Compare.
nonisolated enum ChangesFormatting {
    static let diffStrings = CodeViewerPayload.Strings(
        notShown: String(localized: "Diff not shown"),
        cutShort: CodeViewerPayload.Strings.standard.cutShort,
        binary: CodeViewerPayload.Strings.standard.binary
    )

    static func fileCount(_ count: Int) -> String {
        let formatted = count.formatted(.number)
        return count == 1 ? "\(formatted) file" : "\(formatted) files"
    }

    static func formattedCount(_ count: Int) -> String {
        count.formatted(.number)
    }

    static func truncatedFooter(shownFiles: Int) -> String {
        let formatted = shownFiles.formatted(.number)
        let noun = shownFiles == 1 ? "file" : "files"
        return "Showing the first \(formatted) changed \(noun)."
    }

    static func shortSHA(_ sha: String) -> String {
        String(sha.prefix(7))
    }

    static func scopeChipTitle(_ scope: ChangesQuery.Scope) -> String {
        switch scope {
        case .branch: "Changes"
        case .uncommitted: "Uncommitted"
        case .commit: "Commit"
        }
    }

    static func comparisonLabel(
        scope: ChangesQuery.Scope, changes: Changes?, refs: GitRefs?
    ) -> ComparisonChipLabel? {
        switch scope {
        case .branch(let explicitBase):
            let base = explicitBase ?? changes?.base?.ref ?? refs?.defaultBase ?? changes?.base.map { shortSHA($0.sha) }
            let head = refs?.head.branch ?? refs?.head.sha.map(shortSHA) ?? changes?.head.map(shortSHA)
            if let head, let base {
                return .range(from: head, to: base)
            }
            if let base {
                return .single(base)
            }
            return nil
        case .uncommitted:
            return nil
        case .commit(let sha):
            return .single(shortSHA(sha))
        }
    }

    static func emptyTitle(for scope: ChangesQuery.Scope) -> String {
        switch scope {
        case .branch: "No changes yet"
        case .uncommitted: "No uncommitted changes"
        case .commit: "No changes in this commit"
        }
    }

    static func refSourceLabel(remote: Bool) -> String {
        remote ? "on GitHub" : "in the sandbox"
    }

    static func repoName(_ repo: Repo) -> String {
        repo.path.split(separator: "/").last.map(String.init) ?? repo.path
    }

    /// True when the file carries diff hunks that `CodeDiffView` can collapse and expand.
    static func isFoldable(_ file: FileChange) -> Bool {
        guard !file.binary, let patch = file.patch, !patch.isEmpty else { return false }
        return patch.hasPrefix("@@ ") || patch.contains("\n@@ ")
    }

    static func diffFile(from file: FileChange) -> CodeDiffFile {
        CodeDiffFile(
            path: file.path,
            oldPath: file.oldPath,
            status: file.status.rawValue,
            added: file.added,
            removed: file.removed,
            binary: file.binary,
            patch: file.patch,
            patchTruncated: file.patchTruncated
        )
    }

    static func isEquivalentScope(
        _ lhs: ChangesQuery.Scope, _ rhs: ChangesQuery.Scope, defaultBase: String?
    ) -> Bool {
        switch (lhs, rhs) {
        case (.uncommitted, .uncommitted):
            return true
        case (.commit(let left), .commit(let right)):
            return left == right
        case (.branch(let leftBase), .branch(let rightBase)):
            let resolvedLeft = leftBase ?? defaultBase
            let resolvedRight = rightBase ?? defaultBase
            return resolvedLeft == resolvedRight
        default:
            return false
        }
    }

    static func filterRefs(_ refs: [GitRefs.Ref], query: String) -> [GitRefs.Ref] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return refs }
        return refs.filter {
            $0.name.localizedStandardContains(needle)
                || refSourceLabel(remote: $0.remote).localizedStandardContains(needle)
        }
    }

    static func filterCommits(_ commits: [GitRefs.Commit], query: String) -> [GitRefs.Commit] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return commits }
        return commits.filter {
            $0.subject.localizedStandardContains(needle)
                || $0.sha.localizedStandardContains(needle)
                || $0.author.localizedStandardContains(needle)
        }
    }

    static func refsFailureMessage(_ error: ServiceError) -> String {
        switch error {
        case .api(_, let message, _): message
        case .noAnswer: "There was no answer. Check your connection and try again."
        case .signedOut: "You\u{2019}re signed out. Sign in again."
        case .badAnswer: "The server\u{2019}s answer couldn\u{2019}t be read. Try again."
        }
    }
}
