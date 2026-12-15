import Foundation
import Testing
@testable import CloudSWE

@Suite struct ReadStateTests {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    private func defaults() -> UserDefaults {
        let name = "read-state-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func aChatFromBeforeTheFirstRunStartsRead() {
        let state = ReadState(defaults: defaults(), now: start)
        #expect(!state.isUnread(Sample.summary(updatedAt: start.addingTimeInterval(-60))))
    }

    @Test func aChatThatChangesAfterTheFirstRunIsUnreadUntilOpened() {
        let state = ReadState(defaults: defaults(), now: start)
        let chat = Sample.summary(updatedAt: start.addingTimeInterval(60))
        #expect(state.isUnread(chat))
        state.markRead(chat)
        #expect(!state.isUnread(chat))
        #expect(state.isUnread(Sample.summary(updatedAt: start.addingTimeInterval(120))))
    }

    @Test func readStateSurvivesARestart() {
        let store = defaults()
        let chat = Sample.summary(updatedAt: start.addingTimeInterval(60))
        ReadState(defaults: store, now: start).markRead(chat)
        let later = ReadState(defaults: store, now: start.addingTimeInterval(3600))
        #expect(!later.isUnread(chat))
        // The first run's baseline is kept, so a chat that changed after it is still unread.
        #expect(later.isUnread(Sample.summary(id: "other", updatedAt: start.addingTimeInterval(30))))
    }

    @Test func aChatReadUpToTheBaselineIsNotWrittenDown() {
        let store = defaults()
        let state = ReadState(defaults: store, now: start)
        state.markRead(Sample.summary(updatedAt: start.addingTimeInterval(-60)))
        #expect(store.dictionary(forKey: "readState.seen") == nil)
    }

    @Test func entriesAtOrBeforeTheBaselineAreDroppedOnLoad() {
        let store = defaults()
        _ = ReadState(defaults: store, now: start)
        let after = Sample.summary(id: "after", updatedAt: start.addingTimeInterval(60))
        store.set(["before": start.addingTimeInterval(-60), "after": after.updatedAt], forKey: "readState.seen")
        let later = ReadState(defaults: store, now: start.addingTimeInterval(3600))
        #expect(store.dictionary(forKey: "readState.seen")?.keys.sorted() == ["after"])
        #expect(!later.isUnread(after))
    }
}
