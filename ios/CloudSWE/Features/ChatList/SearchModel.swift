import Foundation
import Observation

/// What the search field holds, and when it is worth asking the server: after typing pauses.
@Observable
final class SearchModel {
    var text: String

    static let debounce: Duration = .milliseconds(300)

    private let store: SessionListStore
    private let sleep: (Duration) async throws -> Void

    init(
        store: SessionListStore, text: String = "",
        sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.store = store
        self.text = text
        self.sleep = sleep
    }

    /// The text as it is sent: see `SearchText.query`.
    var query: String { SearchText.query(text) }

    /// Run for each new `query`, after cancelling the run for the one before. An empty field clears the results at once,
    /// and a query already answered, as when the screen comes back, is not asked again.
    func queryChanged() async {
        let query = query
        if !query.isEmpty {
            if let held = store.searchResults, held.query == query, held.results.error == nil { return }
            do { try await sleep(Self.debounce) } catch { return }
        }
        await store.search(query)
    }
}

/// The search query as the server takes it, and where its words are found in what comes back.
nonisolated enum SearchText {
    /// The typed text as a query: single spaces, cut to the server's limits, which would otherwise refuse it.
    static func query(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).prefix(SearchLimits.terms).joined(separator: " ")
            .cut(to: SearchLimits.query).trimmingCharacters(in: .whitespaces)
    }

    static func words(_ query: String) -> [String] {
        query.split(whereSeparator: \.isWhitespace).map(String.init)
    }

    /// Every place one of the words stands in `text`, whatever its case.
    static func matches(of words: [String], in text: String) -> [Range<String.Index>] {
        var found: [Range<String.Index>] = []
        for word in words where !word.isEmpty {
            var rest = text.startIndex..<text.endIndex
            while let range = text.range(of: word, options: .caseInsensitive, range: rest) {
                found.append(range)
                rest = range.upperBound..<text.endIndex
            }
        }
        return found
    }
}

/// What the screen under the search field shows for a query.
enum SearchPhase {
    /// Nothing typed.
    case prompt
    case searching
    case failed(SessionSearch, ServiceError)
    case noResults(query: String)
    case results(SessionSearch)

    /// The newest answered query's results stay on screen while the next one is on its way.
    static func of(query: String, held: SessionSearch?, isSearching: Bool) -> SearchPhase {
        guard !query.isEmpty else { return .prompt }
        guard let held else { return .searching }
        switch held.results.state {
        case .loading: return .searching
        case .failed(let error): return isSearching ? .searching : .failed(held, error)
        case .loaded(let rows): return rows.isEmpty ? .noResults(query: held.query) : .results(held)
        }
    }
}

/// One search result as its row shows it.
nonisolated struct SearchRowContent: Hashable, Sendable {
    var title: String
    /// Where the chat stands, or the stretch of a message that matched.
    var detail: String
    var statusTone: DSStatusTone?
    var accessibilityLabel: String

    init(
        _ result: SearchSessionsResponse.Result, words: [String], now: Date, calendar: Calendar = .current,
        locale: Locale = .current
    ) {
        let chat = result.session
        let isArchived = chat.archivedAt != nil
        let age = ChatAge.recent(chat.updatedAt, now: now, calendar: calendar)
        let state = isArchived ? "Archived" : ChatText.status(chat)
        title = ChatText.title(chat)
        statusTone = isArchived ? nil : chat.statusTone

        let matched: String
        switch result.match {
        case .preview(let snippet):
            let plain = PreviewText.plain(snippet)
            detail = [isArchived ? state : nil, plain].compactMap(\.self).joined(separator: " · ")
            matched = "matched in a message"
        case .repo:
            let repository = chat.baseRepo.map { Self.repository($0.name, showing: words) }
            detail = [state, repository.map { "in \($0)" }].compactMap(\.self).joined(separator: " · ")
            matched = "matched in the repository"
        case .title, .unknown:
            detail = [state, age.label(calendar: calendar, locale: locale)].compactMap(\.self).joined(separator: " · ")
            matched = "matched in the title"
        }

        var spoken = detail
        if case .title = result.match {
            spoken = [state, age.spoken(calendar: calendar, locale: locale)].compactMap(\.self).joined(separator: ", ")
        }
        accessibilityLabel = [title, spoken, matched].filter { !$0.isEmpty }.joined(separator: ", ")
    }

    /// The short name, unless a word is only in the owner's part: the server matches the whole `owner/repo`.
    private static func repository(_ name: String, showing words: [String]) -> String {
        let short = ChatText.shortName(name)
        let hidden = words.contains { word in
            !SearchText.matches(of: [word], in: name).isEmpty && SearchText.matches(of: [word], in: short).isEmpty
        }
        return hidden ? name : short
    }
}
