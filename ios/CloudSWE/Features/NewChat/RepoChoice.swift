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

    init(url: String, name: String) {
        self.url = url
        self.name = name
    }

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
}

/// A repository of an earlier chat, for the picker's `Recent` list.
nonisolated struct RecentRepo: Hashable, Sendable, Identifiable {
    let repo: RepoChoice
    let usedAt: Date

    var id: String { repo.id }

    /// Each base repository of these chats once, the most recently used first.
    static func list(from chats: [SessionSummary]) -> [RecentRepo] {
        var seen = Set<String>()
        return chats.sorted { $0.updatedAt > $1.updatedAt }.compactMap { chat in
            guard let base = chat.baseRepo else { return nil }
            let repo = RepoChoice(url: base.url, name: base.name)
            return seen.insert(repo.id).inserted ? RecentRepo(repo: repo, usedAt: chat.updatedAt) : nil
        }
    }

    /// When it was used, as the board words it: `used 1m ago`, `used 2h ago`, `used last week`, `used in October`.
    func age(now: Date, calendar: Calendar = .current, locale: Locale = .current) -> String {
        let seconds = now.timeIntervalSince(usedAt)
        let day: TimeInterval = 86_400
        if seconds < 60 { return "used just now" }
        if seconds < 3_600 { return "used \(Int(seconds / 60))m ago" }
        if seconds < day { return "used \(Int(seconds / 3_600))h ago" }
        if seconds < 7 * day { return "used \(Int(seconds / day))d ago" }
        if seconds < 14 * day { return "used last week" }
        var style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone).month(.wide)
        if !calendar.isDate(usedAt, equalTo: now, toGranularity: .year) { style = style.year() }
        return "used in \(usedAt.formatted(style))"
    }
}

/// `BranchName` in `protocol/src/git.ts`, so a name the server would refuse is caught where it is typed.
nonisolated enum BranchRules {
    static func isValid(_ name: String) -> Bool {
        name.utf16.count <= 200 && name.wholeMatch(of: /[A-Za-z0-9_][A-Za-z0-9._\/\-]*/) != nil
            && !name.contains("..") && !name.hasSuffix("/") && !name.hasSuffix(".lock")
    }
}
