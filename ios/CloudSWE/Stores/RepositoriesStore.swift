import Foundation
import Observation

/// Every repository the GitHub App can reach, for the new chat's picker. Fetched when the picker opens and on pull to
/// refresh, never at launch. The route has no pages, and a failed read never takes rows away.
@Observable
final class RepositoriesStore {
    /// Newest push first, as the server sends them.
    let repositories: RemoteList<AccessibleRepository>

    init(service: any CloudService, now: @escaping @MainActor () -> Date = { .now }) {
        repositories = RemoteList(now: now) { _ in
            (try await service.repositories().repositories, nil)
        }
    }
}
