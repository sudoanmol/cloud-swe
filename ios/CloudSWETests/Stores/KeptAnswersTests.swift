import Foundation
import Observation
import Synchronization
import Testing
import UIKit

@testable import CloudSWE

/// A folder for one test's kept answers, removed when the test ends.
private final class KeptFolder {
    let kept: KeptAnswers
    private let directory: URL

    init() {
        directory = FileManager.default.temporaryDirectory.appending(path: "kept-\(UUID().uuidString)")
        kept = KeptAnswers(directory: directory)
    }

    deinit {
        try? FileManager.default.removeItem(at: directory)
    }
}

/// True when anything `read` looked at changed while `change` ran.
@MainActor
private func redraws(_ read: @escaping () -> Void, during change: () async -> Void) async -> Bool {
    let changed = Mutex(false)
    withObservationTracking(read) { changed.withLock { $0 = true } }
    await change()
    return changed.withLock { $0 }
}

@Suite(.timeLimit(.minutes(1)))
struct KeptAnswersTests {
    @Test func whatIsKeptReadsBackTheSame() {
        let folder = KeptFolder()
        let names = SampleState.chats.environments.map(\.name)
        #expect(!names.isEmpty)
        folder.kept.write(names, as: .environments)
        folder.kept.write(Sample.credential(.worker), as: .modelKey)
        #expect(folder.kept.read(.environments, as: [String].self) == names)
        #expect(folder.kept.read(.modelKey, as: ModelCredentialStatus.self) == Sample.credential(.worker))
        // Nothing was kept under this name, and a file that reads as another type is no answer.
        #expect(folder.kept.read(.account, as: GitHubAccount.self) == nil)
        #expect(folder.kept.read(.modelKey, as: [String].self) == nil)
    }

    @Test func forgettingRemovesEveryAnswer() {
        let folder = KeptFolder()
        folder.kept.write(Sample.credential(), as: .modelKey)
        folder.kept.forget()
        #expect(folder.kept.read(.modelKey, as: ModelCredentialStatus.self) == nil)
    }

    @Test func aWriteAfterForgettingKeepsNothingForTheNextSignIn() {
        let folder = KeptFolder()
        let ended = folder.kept
        let copy = ended
        ended.forget()
        copy.write(Sample.credential(), as: .modelKey)
        // The next sign-in opens the same folder with a value of its own, and finds nothing of the last one.
        let next = KeptAnswers(directory: ended.directory)
        #expect(next.read(.modelKey, as: ModelCredentialStatus.self) == nil)
        next.write(Sample.credential(.worker), as: .modelKey)
        #expect(next.read(.modelKey, as: ModelCredentialStatus.self) == Sample.credential(.worker))
    }

    @Test func withNoFolderNothingIsKept() {
        KeptAnswers.none.write(Sample.credential(), as: .modelKey)
        #expect(KeptAnswers.none.read(.modelKey, as: ModelCredentialStatus.self) == nil)
    }
}

/// The three stores Settings reads, started a second time over the same folder as a new launch would.
@Suite(.timeLimit(.minutes(1)))
struct KeptSettingsTests {
    @Test func theModelKeyShowsAtOnceAndChangesOnlyWhenTheServerSaysOtherwise() async throws {
        let folder = KeptFolder()
        var state = SampleState()
        state.modelCredential = Sample.credential(.noKey)
        let service = SampleService(state)
        let first = ModelKeyStore(service: service, kept: folder.kept)
        #expect(first.status == .loading)
        await first.refresh()

        let second = ModelKeyStore(service: service, kept: folder.kept)
        #expect(second.status == .loaded(Sample.credential(.noKey)))
        #expect(second.needsKey)
        // The same answer redraws nothing.
        let same = await redraws({ _ = second.status }, during: { await second.refresh() })
        #expect(!same)
        // A key saved on another device shows after the next read, and is what the next launch starts with.
        service.update { $0.modelCredential = Sample.credential(.client) }
        let different = await redraws({ _ = second.status }, during: { await second.refresh() })
        #expect(different)
        #expect(ModelKeyStore(service: service, kept: folder.kept).status == .loaded(Sample.credential(.client)))
    }

    @Test func aKeySavedHereIsKeptToo() async throws {
        let folder = KeptFolder()
        var state = SampleState()
        state.modelCredential = Sample.credential(.noKey)
        let service = SampleService(state)
        let store = ModelKeyStore(service: service, kept: folder.kept)
        await store.refresh()
        try await store.set("sk-ant-marker")
        let next = ModelKeyStore(service: service, kept: folder.kept)
        #expect(next.status.value?.source == .known(.client))
        // The status is kept, never the key.
        let file = try #require(folder.kept.directory).appending(path: "model-key.json")
        #expect(try !String(contentsOf: file, encoding: .utf8).contains("sk-ant-marker"))
    }

    @Test func theEnvironmentsNamesShowAtOnceAndTheRestWaitsForTheServer() async throws {
        let folder = KeptFolder()
        let service = SampleService(.chats)
        let first = EnvironmentStore(service: service, kept: folder.kept, now: { Sample.now })
        #expect(first.names == nil)
        await first.environments.refresh()
        #expect(first.environment(named: "staging")?.variables["NODE_ENV"]?.value == "staging")

        let second = EnvironmentStore(service: service, kept: folder.kept, now: { Sample.now })
        #expect(second.names == ["dev", "production", "staging"])
        // An environment's own screen has nothing to show until the server answers.
        #expect(second.environments.state == .loading)
        #expect(second.environment(named: "staging") == nil)
        await second.environments.refresh()
        #expect(second.environment(named: "staging")?.variables["NODE_ENV"]?.value == "staging")
        // A change made here is kept without waiting for a launch.
        try await second.create("preview")
        let third = EnvironmentStore(service: service, kept: folder.kept, now: { Sample.now })
        #expect(third.names == ["dev", "preview", "production", "staging"])
    }

    @Test func noVariableValueIsKeptOnThePhone() async throws {
        let folder = KeptFolder()
        let store = EnvironmentStore(service: SampleService(.chats), kept: folder.kept, now: { Sample.now })
        await store.environments.refresh()
        try await store.setVariable("PLANTED", to: "kept-value-marker", in: "staging")
        #expect(store.environment(named: "staging")?.variables["PLANTED"]?.value == "kept-value-marker")

        let file = try #require(folder.kept.directory).appending(path: "environments.json")
        let written = try String(contentsOf: file, encoding: .utf8)
        #expect(written.contains("staging"))
        #expect(!written.contains("kept-value-marker"))
        #expect(!written.contains("PLANTED"))
    }

    @Test func aFailedFirstReadOffersARetryAndNoKeptNames() async {
        let folder = KeptFolder()
        let service = SampleService(.chats)
        await EnvironmentStore(service: service, kept: folder.kept, now: { Sample.now }).environments.refresh()
        let next = EnvironmentStore(service: service, kept: folder.kept, now: { Sample.now })
        service.onNext(.environments, .fail(.noAnswer))
        await next.environments.refresh()
        #expect(next.names == nil)
        #expect(next.environments.error == .noAnswer)
    }

    @Test func theAccountAndItsPictureShowAtOnceAndAreReadAgainOncePerLaunch() async {
        let folder = KeptFolder()
        let service = SampleService(.chats)
        let fetches = Mutex(0)
        let fetch: AccountStore.AvatarFetch = { _ in
            fetches.withLock { $0 += 1 }
            return Sample.avatarBytes()
        }
        let first = AccountStore(service: service, kept: folder.kept, fetchAvatar: fetch)
        #expect(first.account == .loading)
        await first.load()
        await first.avatarSettled()

        let second = AccountStore(service: service, kept: folder.kept, fetchAvatar: fetch)
        #expect(second.account.value?.login == "sudoanmol")
        #expect(second.avatar != nil)
        // The kept account is only the last one known: Settings still asks the server, once.
        let same = await redraws(
            { _ = (second.account, second.avatar) },
            during: {
                await second.load()
                await second.avatarSettled()
                await second.load()
            })
        #expect(!same)
        #expect(service.calls(to: .account).count == 2)
        #expect(fetches.withLock { $0 } == 2)
    }

    @Test func theKeptPictureIsDrawnWhenTheCardFirstAsksNotAtLaunch() async {
        let folder = KeptFolder()
        let service = SampleService(.chats)
        let first = AccountStore(service: service, kept: folder.kept, fetchAvatar: { _ in Sample.avatarBytes() })
        await first.load()
        await first.avatarSettled()

        let next = AccountStore(service: service, kept: folder.kept, fetchAvatar: { _ in Sample.avatarBytes() })
        #expect(next.keptPictureDraws == 0)
        #expect(next.avatar != nil)
        #expect(next.avatar != nil)
        #expect(next.keptPictureDraws == 1)
    }

    @Test func aNewPictureAtTheSameAddressReplacesTheKeptOne() async throws {
        let folder = KeptFolder()
        let service = SampleService(.chats)
        let bytes = Mutex(Sample.avatarBytes())
        let fetch: AccountStore.AvatarFetch = { _ in bytes.withLock { $0 } }
        let first = AccountStore(service: service, kept: folder.kept, fetchAvatar: fetch)
        await first.load()
        await first.avatarSettled()

        // GitHub keeps a picture's address when the picture changes.
        let other = try #require(UIGraphicsImageRenderer(size: CGSize(width: 40, height: 40)).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 40, height: 40))
        }.pngData())
        bytes.withLock { $0 = other }
        let second = AccountStore(service: service, kept: folder.kept, fetchAvatar: fetch)
        let before = second.avatar
        #expect(before != nil)
        await second.load()
        await second.avatarSettled()
        #expect(second.avatar !== before)
        #expect(folder.kept.read(.picture, as: AccountStore.Picture.self)?.bytes == other)
    }

    @Test func aPictureThatCannotBeFetchedLeavesTheKeptOneUp() async {
        let folder = KeptFolder()
        let service = SampleService(.chats)
        let first = AccountStore(service: service, kept: folder.kept, fetchAvatar: { _ in Sample.avatarBytes() })
        await first.load()
        await first.avatarSettled()
        let second = AccountStore(
            service: service, kept: folder.kept, fetchAvatar: { _ in throw URLError(.notConnectedToInternet) })
        await second.load()
        await second.avatarSettled()
        #expect(second.avatar != nil)
    }

    @Test func aPictureKeptForAnotherAddressIsNotShown() async {
        let folder = KeptFolder()
        let service = SampleService(.chats)
        let first = AccountStore(service: service, kept: folder.kept, fetchAvatar: { _ in Sample.avatarBytes() })
        await first.load()
        await first.avatarSettled()
        folder.kept.write(
            GitHubAccount(id: "1", login: "other", name: nil, avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4"),
            as: .account)
        let second = AccountStore(service: service, kept: folder.kept, fetchAvatar: { _ in Sample.avatarBytes() })
        #expect(second.account.value?.login == "other")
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
