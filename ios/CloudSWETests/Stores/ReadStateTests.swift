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

    @Test func markReadIsMonotonicAndResetClearsPersistedState() {
        let store = defaults()
        let state = ReadState(defaults: store, now: start)
        let chat = Sample.summary(id: "c1", updatedAt: start.addingTimeInterval(120))
        state.markRead(chat)
        // An older timestamp must not roll back the read marker.
        state.markRead(chat.id, updatedAt: start.addingTimeInterval(60))
        #expect(!state.isUnread(chat))

        // Never opened, and changed after the first launch: unread until a reset moves the baseline.
        let unopened = Sample.summary(id: "c2", updatedAt: start.addingTimeInterval(60))
        #expect(state.isUnread(unopened))
        #expect(store.dictionary(forKey: "readState.seen") != nil)

        state.reset()
        #expect(store.dictionary(forKey: "readState.seen") == nil)
        // After reset, a new launch gets a fresh baseline at its own `now`.
        let next = ReadState(defaults: store, now: start.addingTimeInterval(300))
        #expect(!next.isUnread(chat))
        #expect(!next.isUnread(unopened))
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
