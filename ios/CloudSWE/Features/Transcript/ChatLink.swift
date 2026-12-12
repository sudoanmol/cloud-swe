import Foundation

/// Where a link in a reply goes. A web address (a pull request, an issue) opens outside the app, so the GitHub app
/// takes it. Anything else is a file in the sandbox, like `src/theme.ts:42`, and opens the file view at that line.
nonisolated enum ChatLink: Hashable, Sendable {
    case web(URL)
    /// A path relative to the workspace, as the Files routes take it.
    case file(path: String, line: Int?)

    /// A file link is placed by `WorkspacePaths`, the same rule as the Work log's "Open in Files": a relative path
    /// goes inside the base repository, and an absolute sandbox path is cut to the workspace. A path that leaves the
    /// workspace opens nothing.
    init?(_ url: URL, paths: WorkspacePaths) {
        if let scheme = url.scheme?.lowercased(), scheme != "file" {
            guard ["http", "https", "mailto"].contains(scheme) else { return nil }
            self = .web(url)
            return
        }
        let raw = (url.scheme == nil ? url.absoluteString.removingPercentEncoding : url.path) ?? url.path
        let (path, line) = Self.splitLine(raw)
        guard let inside = paths.resolve(path) else { return nil }
        self = .file(path: inside, line: line)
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
