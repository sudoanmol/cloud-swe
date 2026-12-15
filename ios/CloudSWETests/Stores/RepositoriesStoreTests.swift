import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct RepositoriesStoreTests {
    @Test func loadsAndRefreshesRepositoriesInServerOrder() async {
        let service = SampleService(SampleState())
        let store = RepositoriesStore(service: service, now: { Sample.now })
        await store.repositories.refresh()
        #expect(store.repositories.rows == Sample.repositories)
        #expect(!store.repositories.hasMore)

        service.update { $0.repositories.append(Sample.repository("sudoanmol/new-one")) }
        await store.repositories.refresh()
        #expect(store.repositories.rows.last?.name == "sudoanmol/new-one")
    }
}
