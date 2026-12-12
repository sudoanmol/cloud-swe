import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct RepositoriesStoreTests {
    private func makeStore(_ state: SampleState = SampleState()) -> (SampleService, RepositoriesStore) {
        let service = SampleService(state)
        return (service, RepositoriesStore(service: service, now: { Sample.now }))
    }

    @Test func readsNothingUntilAsked() {
        let (service, store) = makeStore()
        #expect(store.repositories.state == .loading)
        #expect(service.calls(to: .repositories).isEmpty)
    }

    @Test func loadsEveryRepositoryInTheServersOrder() async {
        let (service, store) = makeStore()
        await store.repositories.refresh()
        #expect(store.repositories.rows == Sample.repositories)
        #expect(store.repositories.rows.first?.name == "sudoanmol/cloud-swe")
        #expect(!store.repositories.hasMore)
        #expect(service.calls(to: .repositories).count == 1)
    }

    @Test func aRefreshReadsTheListAgain() async {
        let (service, store) = makeStore()
        await store.repositories.refresh()
        service.update { $0.repositories.append(Sample.repository("sudoanmol/new-one")) }
        await store.repositories.refresh()
        #expect(store.repositories.rows.last?.name == "sudoanmol/new-one")
        #expect(service.calls(to: .repositories).count == 2)
    }

    @Test func aFailedReadSaysSoAndATryAgainLoads() async {
        let (service, store) = makeStore()
        service.onNext(.repositories, .fail(.refusal(.internalError)))
        await store.repositories.refresh()
        #expect(store.repositories.error?.code == .internalError)
        #expect(store.repositories.rows.isEmpty)
        await store.repositories.refresh()
        #expect(store.repositories.error == nil)
        #expect(store.repositories.rows.count == Sample.repositories.count)
    }

    @Test func aFailedRefreshKeepsTheRowsAlreadyShown() async {
        let (service, store) = makeStore()
        await store.repositories.refresh()
        service.onNext(.repositories, .fail(.noAnswer))
        await store.repositories.refresh()
        #expect(store.repositories.rows.count == Sample.repositories.count)
        #expect(store.repositories.failure == .noAnswer)
    }

    @Test func anAccountWithNoRepositoriesLoadsEmpty() async {
        var state = SampleState()
        state.repositories = []
        let (_, store) = makeStore(state)
        await store.repositories.refresh()
        #expect(store.repositories.state == .loaded([]))
    }
}
