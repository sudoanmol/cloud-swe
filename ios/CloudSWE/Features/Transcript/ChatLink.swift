import Foundation

/// Where a link in a reply goes. A web address (a pull request, an issue) opens outside the app, so the GitHub app
/// takes it. Anything else is a file in the sandbox, like `src/theme.ts:42`, and opens the file view at that line.
nonisolated enum ChatLink: Hashable, Sendable {
    case web(URL)
    /// A path relative to the workspace, as the Files routes take it.
    case file(path: String, line: Int?)

    /// - Parameters:
    ///   - repoPath: the base repository's folder in the workspace. A reply names files relative to the repository,
    ///     so a relative path is placed inside it.
    ///   - repos: every repository folder of the session. An absolute path, as the agent sees files in the sandbox
    ///     (`/home/user/cloud-swe/src/theme.ts` on E2B, `/workspace/<id>/cloud-swe/…` in Docker), is cut to start at
    ///     the repository it is in, since the app doesn't know the sandbox's root.
    init?(_ url: URL, repoPath: String?, repos: [String] = []) {
        if let scheme = url.scheme?.lowercased(), scheme != "file" {
            guard ["http", "https", "mailto"].contains(scheme) else { return nil }
            self = .web(url)
            return
        }
        let raw = (url.scheme == nil ? url.absoluteString.removingPercentEncoding : url.path) ?? url.path
        var (path, line) = Self.splitLine(raw)
        let parts = path.split(separator: "/").filter { $0 != "." }
        guard !parts.isEmpty, !parts.contains("..") else { return nil }
        path = parts.joined(separator: "/")
        if raw.hasPrefix("/") {
            guard let inside = Self.workspacePath(absolute: parts.map(String.init), repos: [repoPath].compactMap(\.self) + repos)
            else { return nil }
            path = inside
        } else if let repoPath, !repoPath.isEmpty, path != repoPath, !path.hasPrefix(repoPath + "/") {
            path = "\(repoPath)/\(path)"
        }
        self = .file(path: path, line: line)
    }

    /// The sandbox's working directory on E2B (the template's workdir); in Docker it is `/workspace/<id>`.
    private static let sandboxRoots: [[String]] = [["home", "user"], ["workspace"]]

    /// An absolute sandbox path made relative to the workspace: from the first repository folder in it, or after a
    /// known sandbox root. Nil when it is neither, because then it isn't known to be in the workspace.
    private static func workspacePath(absolute parts: [String], repos: [String]) -> String? {
        for repo in repos where !repo.isEmpty {
            let folder = repo.split(separator: "/").map(String.init)
            guard folder.count <= parts.count else { continue }
            for start in 0...(parts.count - folder.count) where Array(parts[start..<(start + folder.count)]) == folder {
                return parts[start...].joined(separator: "/")
            }
        }
        for root in sandboxRoots where parts.count > root.count && Array(parts.prefix(root.count)) == root {
            var rest = parts.dropFirst(root.count)
            // Docker's root has the workspace's ID under /workspace.
            if root == ["workspace"], let id = rest.first, UUID(uuidString: id) != nil { rest = rest.dropFirst() }
            return rest.isEmpty ? nil : rest.joined(separator: "/")
        }
        return nil
    }

    /// `src/theme.ts:42`, `src/theme.ts:42:7` and `src/theme.ts#L42` name a line.
    private static func splitLine(_ text: String) -> (String, Int?) {
        if let hash = text.range(of: "#L"), let line = Int(text[hash.upperBound...].prefix { $0.isNumber }) {
            return (String(text[..<hash.lowerBound]), line)
        }
        var parts = text.split(separator: ":", omittingEmptySubsequences: false)
        var numbers: [Int] = []
        while parts.count > 1, let number = parts.last.flatMap({ Int($0) }) {
            numbers.insert(number, at: 0)
            parts.removeLast()
        }
        return (parts.joined(separator: ":"), numbers.first)
    }
}
