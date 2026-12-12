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
