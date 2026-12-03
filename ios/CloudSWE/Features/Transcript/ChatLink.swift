import Foundation

/// Where a link in a reply goes. A web address (a pull request, an issue) opens outside the app, so the GitHub app
/// takes it. Anything else is a file in the sandbox, like `src/theme.ts:42`, and opens the file view at that line.
nonisolated enum ChatLink: Hashable, Sendable {
    case web(URL)
    /// A path relative to the workspace, as the Files routes take it.
    case file(path: String, line: Int?)

    /// - Parameter repoPath: the base repository's folder in the workspace. A reply names files relative to the
    ///   repository, so a relative path is placed inside it.
    init?(_ url: URL, repoPath: String?) {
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
        if !raw.hasPrefix("/"), let repoPath, !repoPath.isEmpty, path != repoPath, !path.hasPrefix(repoPath + "/") {
            path = "\(repoPath)/\(path)"
        }
        self = .file(path: path, line: line)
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
