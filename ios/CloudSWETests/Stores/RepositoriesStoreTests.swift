import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct RepositoriesStoreTests {
    @Test func loadsAndRefreshesRepositoriesInServerOrder() async {
        let service = SampleService(SampleState())
        let repositories = AppModel.sample(service).repositories
        await repositories.refresh()
        #expect(repositories.rows == Sample.repositories)
        #expect(!repositories.hasMore)

        service.update { $0.repositories.append(Sample.repository("sudoanmol/new-one")) }
        await repositories.refresh()
        #expect(repositories.rows.last?.name == "sudoanmol/new-one")
    }
}
