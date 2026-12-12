import Foundation

/// Turns a path the agent or a reply wrote into the `WorkspacePath` the Files routes take: relative to the workspace
/// root, no leading slash, no `.` or `..`. One helper for every "Open in Files" (a Work log step, a reply's file link),
/// so each shape of path lands on the same file.
///
/// The sandbox's working directory is the workspace root, and each repository is cloned into a folder under it
/// (`Repo.path`). A path comes in one of these shapes:
/// - **Absolute**: `/home/user/cloud-swe-e2e/src/x.ts` (E2B) or `/workspace/<id>/cloud-swe-e2e/src/x.ts` (Docker).
///   The root is cut off. A path under neither root is found by its repository folder.
/// - **Relative to the workspace**: `cloud-swe-e2e/src/x.ts`. It already starts with a repository's folder.
/// - **Relative to the repository**: `src/x.ts`. A reply names files as a person would, and an agent that has just
///   cloned a repository does too, so it goes inside the base repository. (A call that used such a path against the
///   workspace root failed and was retried with the folder, which is the shape above.)
nonisolated struct WorkspacePaths: Hashable, Sendable {
    /// The folders of the session's repositories, relative to the workspace.
    let repositories: [String]
    /// The base repository's folder, or the first one when none is the base.
    let base: String?

    init(repos: [Repo]) {
        repositories = repos.map(\.path).filter { !$0.isEmpty }
        base = (repos.first(where: \.base) ?? repos.first).map(\.path).flatMap { $0.isEmpty ? nil : $0 }
    }

    init(session: Session?) {
        self.init(repos: session?.repos ?? [])
    }

    /// The workspace path `raw` names, or nil when it points outside the workspace (`/etc/hosts`, `../x`) or names
    /// nothing (the root itself).
    func resolve(_ raw: String) -> String? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // Pi's tools accept a leading `@` (a file picker's mention) and ignore it.
        if text.hasPrefix("@") { text.removeFirst() }
        if text == "~" || text.hasPrefix("~/") { return clean(String(text.dropFirst(2))) }
        if text.hasPrefix("/") { return absolute(text) }
        guard let parts = segments(text), !parts.isEmpty else { return nil }
        if let base, !startsWithRepository(parts) {
            return join([base] + parts)
        }
        return join(parts)
    }

    // MARK: Absolute paths

    private func absolute(_ path: String) -> String? {
        guard let parts = segments(path) else { return nil }
        if let rest = Self.belowRoot(parts) { return join(rest) }
        // A root this app doesn't know: the path is placed by the repository folder it passes through.
        for index in parts.indices where startsWithRepository(Array(parts[index...])) {
            return join(Array(parts[index...]))
        }
        return nil
    }

    /// What follows the sandbox's workspace root, for the roots the server uses: E2B's home folder, and the Docker
    /// double's `/workspace/<id>`. Nil for any other path.
    private static func belowRoot(_ parts: [String]) -> [String]? {
        if parts.starts(with: ["home", "user"]) { return Array(parts.dropFirst(2)) }
        guard parts.first == "workspace" else { return nil }
        let isDockerID = parts.dropFirst().first.map { $0.count == 36 && $0.allSatisfy { $0.isHexDigit || $0 == "-" } }
        return Array(parts.dropFirst(isDockerID == true ? 2 : 1))
    }

    // MARK: Pieces

    private func clean(_ relative: String) -> String? {
        segments(relative).flatMap(join)
    }

    /// The parts of a path with `.` and empty parts dropped; nil when it climbs out with `..`.
    private func segments(_ path: String) -> [String]? {
        let parts = path.split(separator: "/", omittingEmptySubsequences: true).map(String.init).filter { $0 != "." }
        return parts.contains("..") ? nil : parts
    }

    private func join(_ parts: [String]) -> String? {
        let path = parts.joined(separator: "/")
        return path.isEmpty || path.contains("\0") || path.contains("\n") ? nil : path
    }

    private func startsWithRepository(_ parts: [String]) -> Bool {
        repositories.contains { repository in
            let folder = repository.split(separator: "/").map(String.init)
            return parts.count >= folder.count && Array(parts.prefix(folder.count)) == folder
        }
    }
}
