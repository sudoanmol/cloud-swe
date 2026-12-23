import Foundation

/// A repository a new chat can clone.
nonisolated struct RepoChoice: Hashable, Sendable, Identifiable {
    /// The plain https URL sent to the server.
    let url: String
    /// `owner/repo` on GitHub, otherwise host and path.
    let name: String

    /// GitHub names ignore case, and the server keeps them in lower case.
    var id: String { url.lowercased() }
    /// The last part of the name, such as `cloud-swe`.
    var title: String { name.split(separator: "/").last.map(String.init) ?? name }
    /// Everything before it, such as `sudoanmol`.
    var owner: String { name.split(separator: "/").dropLast().joined(separator: "/") }
}

nonisolated extension RepoChoice {
    /// A pasted GitHub URL or `owner/repo`, or nil when the text is neither. The rules are the GitHub half of
    /// `canonicalRepoUrl` in `protocol/src/git.ts`.
    init?(pasted text: String) {
        var path = Substring(text.trimmingCharacters(in: .whitespacesAndNewlines))
        let hasScheme = Self.strip("https://", from: &path)
        _ = Self.strip("www.", from: &path)
        let hasHost = Self.strip("github.com/", from: &path)
        if hasScheme, !hasHost { return nil }
        while path.hasSuffix("/") { path = path.dropLast() }
        if path.hasSuffix(".git") { path = path.dropLast(4) }
        let parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2,
              parts[0].wholeMatch(of: /[A-Za-z0-9][A-Za-z0-9\-]{0,38}/) != nil,
              parts[1].wholeMatch(of: /[A-Za-z0-9._\-]{1,100}/) != nil,
              // A name of dots and dashes alone leaves no folder to clone into.
              parts[1].contains(where: { $0 != "." && $0 != "-" })
        else { return nil }
        let name = "\(parts[0])/\(parts[1])"
        self.init(url: "https://github.com/\(name)", name: name)
    }

    /// Drops `prefix`, whatever its case, and says whether it was there.
    private static func strip(_ prefix: String, from text: inout Substring) -> Bool {
        guard text.prefix(prefix.count).lowercased() == prefix else { return false }
        text = text.dropFirst(prefix.count)
        return true
    }

    /// Each base repository of these chats once, the most recently used first, for the picker's `Recent` list.
    static func recent(from chats: [SessionSummary]) -> [RepoChoice] {
        var seen = Set<String>()
        return chats.sorted { $0.updatedAt > $1.updatedAt }.compactMap { chat in
            guard let base = chat.baseRepo else { return nil }
            let repo = RepoChoice(url: base.url, name: base.name)
            return seen.insert(repo.id).inserted ? repo : nil
        }
    }
}

/// `BranchName` in `protocol/src/git.ts`, so a name the server would refuse is caught where it is typed.
nonisolated enum BranchRules {
    static func isValid(_ name: String) -> Bool {
        name.utf16.count <= 200 && name.wholeMatch(of: /[A-Za-z0-9_][A-Za-z0-9._\/\-]*/) != nil
            && !name.contains("..") && !name.hasSuffix("/") && !name.hasSuffix(".lock")
    }
}

/// What the picker's field holds, as a filter over repositories: a name matches when it holds every word typed, in
/// any case. A pasted GitHub URL or `owner/repo` also matches the repository it names, however it was written.
nonisolated struct RepoQuery: Sendable {
    let words: [String]
    /// The repository the text names, when it is a URL or `owner/repo`.
    let pasted: RepoChoice?

    var isEmpty: Bool { words.isEmpty }

    init(_ text: String) {
        words = text.split(whereSeparator: \.isWhitespace).map(String.init)
        pasted = RepoChoice(pasted: text)
    }

    func matches(_ repo: RepoChoice) -> Bool {
        if pasted?.id == repo.id { return true }
        return words.allSatisfy { repo.name.localizedCaseInsensitiveContains($0) }
    }
}

nonisolated extension AccessibleRepository {
    /// The same repository as a new chat's choice.
    var choice: RepoChoice { RepoChoice(url: url, name: name) }

    /// The repositories the query keeps, in their order. An empty query keeps every one.
    static func matching(_ query: RepoQuery, in repositories: [AccessibleRepository]) -> [AccessibleRepository] {
        repositories.filter { query.matches($0.choice) }
    }
}
