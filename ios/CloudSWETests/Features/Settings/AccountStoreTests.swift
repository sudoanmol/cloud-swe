import Foundation
import Synchronization
import Testing
import UIKit

@testable import CloudSWE

/// Counts the picture fetches and answers what the test says.
private final class Pictures: Sendable {
    private let requested = Mutex<[URL]>([])
    private let answer: @Sendable () throws -> Data

    init(_ answer: @escaping @Sendable () throws -> Data = { Sample.avatarBytes() }) {
        self.answer = answer
    }

    var urls: [URL] { requested.withLock { $0 } }

    var fetch: AccountStore.AvatarFetch {
        { url in
            self.requested.withLock { $0.append(url) }
            return try self.answer()
        }
    }
}

extension AccountStore {
    /// Loads the account and waits for its picture too.
    func loadWithPicture() async {
        await load()
        await avatarTask?.value
    }
}

@Suite(.timeLimit(.minutes(1)))
struct AccountStoreTests {
    private func makeStore(_ pictures: Pictures = Pictures()) -> (SampleService, Pictures, AccountStore) {
        let service = SampleService(.chats)
        return (service, pictures, AccountStore(service: service, fetchAvatar: pictures.fetch))
    }

    @Test func loadsTheAccountAndItsPictureAtCardSize() async throws {
        let (service, pictures, store) = makeStore()
        #expect(store.github.state == .loading)
        await store.load()
        #expect(store.github.value?.login == "sudoanmol")
        await store.avatarTask?.value
        let image = try #require(store.avatar)
        #expect(min(image.size.width, image.size.height) <= CGFloat(AccountStore.avatarPixels))
        #expect(pictures.urls == [URL(string: "https://avatars.githubusercontent.com/u/583231?v=4")])
        #expect(service.calls(to: .account).count == 1)
    }

    @Test func loadReadsOnceAndRefreshReusesTheSamePicture() async {
        let (service, pictures, store) = makeStore()
        await store.load()
        await store.loadWithPicture()
        #expect(service.calls(to: .account).count == 1)
        await store.refresh()
        await store.avatarTask?.value
        #expect(service.calls(to: .account).count == 2)
        #expect(pictures.urls.count == 1)
        #expect(store.avatar != nil)
    }

    @Test func aChangedPictureIsFetchedAgain() async {
        let (service, pictures, store) = makeStore()
        await store.loadWithPicture()
        service.update { state in
            state.account = GitHubAccount(
                id: "583231", login: "sudoanmol", name: nil, avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=5")
        }
        await store.refresh()
        await store.avatarTask?.value
        #expect(pictures.urls.map(\.absoluteString).last?.hasSuffix("v=5") == true)
        #expect(pictures.urls.count == 2)
    }

    @Test func aFailedPictureLeavesThePlaceholderAndIsTriedAgainOnRefresh() async {
        let wanted = Mutex(false)
        let pictures = Pictures { if wanted.withLock({ $0 }) { Sample.avatarBytes() } else { throw URLError(.notConnectedToInternet) } }
        let (_, _, store) = makeStore(pictures)
        await store.loadWithPicture()
        #expect(store.github.value?.login == "sudoanmol")
        #expect(store.avatar == nil)
        wanted.withLock { $0 = true }
        await store.refresh()
        await store.avatarTask?.value
        #expect(store.avatar != nil)
        #expect(pictures.urls.count == 2)
    }

    @Test func bytesThatAreNoImageLeaveThePlaceholder() async {
        let (_, _, store) = makeStore(Pictures { Data("not an image".utf8) })
        await store.loadWithPicture()
        #expect(store.avatar == nil)
    }

    @Test func anAddressThatIsNotHTTPSIsNeverFetched() async {
        let (service, pictures, store) = makeStore()
        service.update { $0.account = GitHubAccount(id: "1", login: "a", name: nil, avatarUrl: "http://a.test/1.png") }
        await store.loadWithPicture()
        #expect(pictures.urls.isEmpty)
        #expect(store.avatar == nil)
    }

    @Test func failedFirstLoadAndFailedRefreshRecoverCleanly() async {
        let (service, _, store) = makeStore()
        service.onNext(.account, .fail(.noAnswer))
        await store.load()
        #expect(store.github.state == .failed(.noAnswer))
        #expect(store.github.error == .noAnswer)
        await store.load()
        #expect(store.github.value?.login == "sudoanmol")
        #expect(store.github.error == nil)

        service.onNext(.account, .fail(.noAnswer))
        await store.refresh()
        #expect(store.github.value?.login == "sudoanmol")
        #expect(store.github.error == .noAnswer)
        await store.refresh()
        #expect(store.github.error == nil)
    }
}
