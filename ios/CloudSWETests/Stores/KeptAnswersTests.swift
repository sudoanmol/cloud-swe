import Foundation
import Observation
import Synchronization
import Testing
import UIKit

@testable import CloudSWE

/// True when anything `read` looked at changed while `change` ran.
@MainActor
func redraws(_ read: @escaping () -> Void, during change: () async -> Void) async -> Bool {
    let changed = Mutex(false)
    withObservationTracking(read) { changed.withLock { $0 = true } }
    await change()
    return changed.withLock { $0 }
}

@Suite(.timeLimit(.minutes(1)))
struct KeptAnswersTests {
    private let folder = TemporaryFolder()

    @Test func whatIsKeptReadsBackForgetsAndNoopsWithoutAFolder() {
        let names = SampleState.chats.environments.map(\.name)
        #expect(!names.isEmpty)
        folder.kept.write(names, as: .environments)
        folder.kept.write(Sample.credential(.server), as: .modelKey(.anthropic))
        #expect(folder.kept.read(.environments, as: [String].self) == names)
        #expect(folder.kept.read(.modelKey(.anthropic), as: ModelCredentialStatus.self) == Sample.credential(.server))
        // Nothing was kept under this name, and a file that reads as another type is no answer.
        #expect(folder.kept.read(.account, as: GitHubAccount.self) == nil)
        #expect(folder.kept.read(.modelKey(.anthropic), as: [String].self) == nil)

        folder.kept.forget()
        #expect(folder.kept.read(.modelKey(.anthropic), as: ModelCredentialStatus.self) == nil)

        KeptAnswers.none.write(Sample.credential(), as: .modelKey(.anthropic))
        #expect(KeptAnswers.none.read(.modelKey(.anthropic), as: ModelCredentialStatus.self) == nil)
    }

    @Test func aWriteAfterForgettingKeepsNothingForTheNextSignIn() {
        let ended = folder.kept
        let copy = ended
        ended.forget()
        copy.write(Sample.credential(), as: .modelKey(.anthropic))
        // The next sign-in opens the same folder with a value of its own, and finds nothing of the last one.
        let next = KeptAnswers(directory: ended.directory)
        #expect(next.read(.modelKey(.anthropic), as: ModelCredentialStatus.self) == nil)
        next.write(Sample.credential(.server), as: .modelKey(.anthropic))
        #expect(next.read(.modelKey(.anthropic), as: ModelCredentialStatus.self) == Sample.credential(.server))
    }

    /// Sample runs, the gallery and tests make the app without saying where to keep answers.
    @Test func anAppMadeWithoutAPlaceKeepsNothing() async throws {
        KeptAnswers.onPhone.forget()
        defer { KeptAnswers.onPhone.forget() }
        let app = AppModel(service: SampleService(.chats))
        await app.sessions.chats.refresh()
        try #require(!app.sessions.chats.rows.isEmpty)
        #expect(KeptAnswers.onPhone.read(.chats, as: [SessionSummary].self) == nil)
    }
}

/// The three stores Settings reads, started a second time over the same folder as a new launch would.
@Suite(.timeLimit(.minutes(1)))
struct KeptSettingsTests {
    private let folder = TemporaryFolder()
    private let service = SampleService(.chats)

    private func modelKeys() -> ModelKeyStore { ModelKeyStore(service: service, kept: folder.kept) }

    private func environments() -> EnvironmentStore {
        EnvironmentStore(service: service, kept: folder.kept, now: { Sample.now })
    }

    private func accounts(
        fetch: @escaping AccountStore.AvatarFetch = { _ in Sample.avatarBytes() }
    ) -> AccountStore {
        AccountStore(service: service, kept: folder.kept, fetchAvatar: fetch)
    }

    @Test func theModelKeyShowsAtOnceAndChangesOnlyWhenTheServerSaysOtherwise() async throws {
        service.update { $0.modelKeys = [:] }
        let first = modelKeys()
        #expect(first[.google].state == .loading)
        await first.refresh()

        let second = modelKeys()
        #expect(second[.google].state == .loaded(Sample.credential(.noKey, for: .google)))
        #expect(second.needsKey(.google))
        // The same answer redraws nothing.
        let same = await redraws({ _ = second[.google].state }, during: { await second.refresh() })
        #expect(!same)
        // A key saved on another device shows after the next read, and is what the next launch starts with.
        service.update { $0.modelKeys[.google] = .client }
        let different = await redraws({ _ = second[.google].state }, during: { await second.refresh() })
        #expect(different)
        #expect(modelKeys()[.google].state == .loaded(Sample.credential(.client, for: .google)))
    }

    @Test func aKeySavedHereIsKeptToo() async throws {
        service.update { $0.modelKeys = [:] }
        let store = modelKeys()
        await store.refresh()
        try await store.set("sk-ant-marker", for: .anthropic)
        let next = modelKeys()
        #expect(next[.anthropic].value?.source == .known(.client))
        // The status is kept, never the key.
        let file = folder.url.appending(path: "model-key-anthropic.json")
        #expect(try !String(contentsOf: file, encoding: .utf8).contains("sk-ant-marker"))
    }

    @Test func theEnvironmentsNamesShowAtOnceAndTheRestWaitsForTheServer() async throws {
        let first = environments()
        #expect(first.names == nil)
        await first.environments.refresh()
        #expect(first.environment(named: "staging")?.variables["NODE_ENV"]?.value == "staging")

        let second = environments()
        #expect(second.names == ["dev", "production", "staging"])
        // An environment's own screen has nothing to show until the server answers.
        #expect(second.environments.state == .loading)
        #expect(second.environment(named: "staging") == nil)
        await second.environments.refresh()
        #expect(second.environment(named: "staging")?.variables["NODE_ENV"]?.value == "staging")
        // A change made here is kept without waiting for a launch.
        try await second.create("preview")
        let third = environments()
        #expect(third.names == ["dev", "preview", "production", "staging"])
    }

    @Test func noVariableValueIsKeptOnThePhone() async throws {
        let store = environments()
        await store.environments.refresh()
        try await store.setVariable("PLANTED", to: "kept-value-marker", in: "staging")
        #expect(store.environment(named: "staging")?.variables["PLANTED"]?.value == "kept-value-marker")

        let file = folder.url.appending(path: "environments.json")
        let written = try String(contentsOf: file, encoding: .utf8)
        #expect(written.contains("staging"))
        #expect(!written.contains("kept-value-marker"))
        #expect(!written.contains("PLANTED"))
    }

    @Test func aFailedFirstReadOffersARetryAndNoKeptNames() async {
        await environments().environments.refresh()
        let next = environments()
        service.onNext(.environments, .fail(.noAnswer))
        await next.environments.refresh()
        #expect(next.names == nil)
        #expect(next.environments.error == .noAnswer)
    }

    @Test func theAccountAndItsPictureShowAtOnceAndAreReadAgainOncePerLaunch() async {
        let fetches = Mutex(0)
        let fetch: AccountStore.AvatarFetch = { _ in
            fetches.withLock { $0 += 1 }
            return Sample.avatarBytes()
        }
        let first = accounts(fetch: fetch)
        #expect(first.github.state == .loading)
        await first.loadWithPicture()

        let second = accounts(fetch: fetch)
        #expect(second.github.value?.login == "sudoanmol")
        #expect(second.avatar != nil)
        // The kept account is only the last one known: Settings still asks the server, once.
        let same = await redraws(
            { _ = (second.github.state, second.avatar) },
            during: {
                await second.loadWithPicture()
                await second.load()
            })
        #expect(!same)
        #expect(service.calls(to: .account).count == 2)
        #expect(fetches.withLock { $0 } == 2)
    }

    @Test func theKeptPictureIsDrawnWhenTheCardFirstAsksNotAtLaunch() async {
        let first = accounts()
        await first.loadWithPicture()

        let next = accounts()
        #expect(next.drawn == nil)
        let image = next.avatar
        #expect(image != nil)
        #expect(next.avatar === image)
    }

    @Test func aNewPictureAtTheSameAddressReplacesTheKeptOne() async throws {
        let bytes = Mutex(Sample.avatarBytes())
        let fetch: AccountStore.AvatarFetch = { _ in bytes.withLock { $0 } }
        let first = accounts(fetch: fetch)
        await first.loadWithPicture()

        // GitHub keeps a picture's address when the picture changes.
        let other = try #require(UIGraphicsImageRenderer(size: CGSize(width: 40, height: 40)).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 40, height: 40))
        }.pngData())
        bytes.withLock { $0 = other }
        let second = accounts(fetch: fetch)
        let before = second.avatar
        #expect(before != nil)
        await second.loadWithPicture()
        #expect(second.avatar !== before)
        #expect(folder.kept.read(.picture, as: AccountStore.Picture.self)?.bytes == other)
    }

    @Test func aPictureThatCannotBeFetchedLeavesTheKeptOneUp() async {
        let first = accounts()
        await first.loadWithPicture()
        let second = accounts { _ in throw URLError(.notConnectedToInternet) }
        await second.loadWithPicture()
        #expect(second.avatar != nil)
    }

    @Test func aPictureKeptForAnotherAddressIsNotShown() async {
        let first = accounts()
        await first.loadWithPicture()
        folder.kept.write(
            GitHubAccount(id: "1", login: "other", name: nil, avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4"),
            as: .account)
        let second = accounts()
        #expect(second.github.value?.login == "other")
        #expect(second.avatar == nil)
    }
}

@MainActor
@Suite(.timeLimit(.minutes(1)))
struct RemoteListSameAnswerTests {
    private nonisolated struct Row: Identifiable, Equatable, Sendable {
        let id: Int
        var title = ""
    }

    @Test func anAnswerWithTheSameRowsRedrawsNothing() async {
        let answer = Mutex([Row(id: 1), Row(id: 2)])
        let list = RemoteList<Row>(now: { Sample.now }) { _ in (answer.withLock { $0 }, nil) }
        await list.refresh()
        let same = await redraws({ _ = list.state }, during: { await list.refresh() })
        #expect(!same)
        answer.withLock { $0[1].title = "renamed" }
        let different = await redraws({ _ = list.state }, during: { await list.refresh() })
        #expect(different)
        #expect(list.rows.last?.title == "renamed")
    }

    @Test func aRecoveryAfterAFailureClearsIt() async {
        let fails = Mutex(false)
        let list = RemoteList<Row>(now: { Sample.now }) { _ in
            if fails.withLock({ $0 }) { throw ServiceError.noAnswer }
            return ([Row(id: 1)], nil)
        }
        await list.refresh()
        fails.withLock { $0 = true }
        await list.refresh()
        #expect(list.isOffline)
        fails.withLock { $0 = false }
        await list.refresh()
        #expect(list.failure == nil)
    }
}
