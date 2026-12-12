import Foundation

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
