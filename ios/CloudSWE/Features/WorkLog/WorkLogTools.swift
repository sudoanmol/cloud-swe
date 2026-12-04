import Foundation

// MARK: - Tool helpers

/// Where a tool's file path points in the workspace: a read or edit names a file relative to the repository, while the
/// Files routes take a workspace path.
nonisolated enum WorkLogPaths {
    static func workspace(_ path: String, in session: Session?) -> String? {
        guard !path.hasPrefix("/") else { return nil }
        let parts = path.split(separator: "/").filter { $0 != "." }
        guard !parts.isEmpty, !parts.contains("..") else { return nil }
        var clean = parts.joined(separator: "/")
        guard let repo = session?.repos.first(where: \.base) ?? session?.repos.first, !repo.path.isEmpty,
            clean != repo.path, !clean.hasPrefix(repo.path + "/")
        else { return clean }
        clean = "\(repo.path)/\(clean)"
        return clean
    }
}

nonisolated extension ToolActivity {
    /// An argument as a non-empty string.
    func workLogString(_ key: String) -> String? {
        if case .string(let value) = arguments?[key], !value.isEmpty { value } else { nil }
    }

    /// A shell command's first line.
    var workLogCommand: String? {
        workLogString("command")?.workLogFirstLine
    }

    /// The output an outcome carries, whichever case it is.
    var workLogOutput: String? {
        switch outcome {
        case .succeeded(let output), .running(let output): output
        case .failed(let failure): failure.output
        case .interrupted(let interrupted): interrupted.output
        case .uncertain(let uncertain): uncertain.output
        case .unavailable, .pending, .unknown: nil
        }
    }

    /// Lines added and removed in an edit, from the unified patch in its details.
    var workLogPatchCounts: (added: Int, removed: Int)? {
        guard case .object(let fields) = details, case .string(let patch) = fields["patch"] else { return nil }
        var added = 0
        var removed = 0
        for line in patch.split(separator: "\n", omittingEmptySubsequences: false) {
            if line.hasPrefix("+++") || line.hasPrefix("---") { continue }
            if line.hasPrefix("+") { added += 1 } else if line.hasPrefix("-") { removed += 1 }
        }
        return (added, removed)
    }
}

nonisolated extension String {
    /// Up to the first newline.
    var workLogFirstLine: String {
        String(prefix { !$0.isNewline })
    }
}
