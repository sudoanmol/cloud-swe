import Foundation
import Testing

@testable import CloudSWE

struct TranscriptPinTests {
    private static let start = Date(timeIntervalSince1970: 1_000)

    private func user(_ id: String) -> TranscriptRow {
        TranscriptRow(id: id, content: .user(text: id, images: []), entry: nil, group: 0)
    }

    private func reply(_ id: String) -> TranscriptRow {
        TranscriptRow(id: id, content: .reply(id), entry: nil, group: 0)
    }

    @Test func theMessageJustSentIsPinnedWhenItLands() {
        var pin = TranscriptPin()
        let before = [user("a"), reply("b")]
        pin.expect(after: before, at: Self.start)
        // Nothing new yet: a row changing under the old message pins nothing.
        let pinned1 = pin.settle(rows: before + [reply("c")], at: Self.start)
        #expect(!pinned1)
        #expect(pin.row == nil)
        let pinned2 = pin.settle(rows: before + [user("d")], at: Self.start.addingTimeInterval(1))
        #expect(pinned2)
        #expect(pin.row == "d")
        // The reply arriving under it leaves it pinned, and is not a second pin.
        let pinned3 = pin.settle(rows: before + [user("d"), reply("e")], at: Self.start.addingTimeInterval(2))
        #expect(!pinned3)
        #expect(pin.row == "d")
    }

    @Test func aMessageNobodySentFromHereIsNotPinned() {
        var pin = TranscriptPin()
        let pinned4 = pin.settle(rows: [user("a"), reply("b"), user("c")], at: Self.start)
        #expect(!pinned4)
        #expect(pin.row == nil)
    }

    @Test func aMessageThatLandsTooLateIsNotPinned() {
        var pin = TranscriptPin()
        pin.expect(after: [user("a")], at: Self.start)
        let late = Self.start.addingTimeInterval(TranscriptPin.patience + 1)
        let pinned5 = pin.settle(rows: [user("a"), user("b")], at: late)
        #expect(!pinned5)
        #expect(pin.row == nil)
        // The request is spent: the next message from elsewhere pins nothing either.
        let pinned6 = pin.settle(rows: [user("a"), user("b"), user("c")], at: late)
        #expect(!pinned6)
    }

    @Test func aPinnedRowThatIsGoneLetsGo() {
        var pin = TranscriptPin()
        pin.expect(after: [], at: Self.start)
        let pinned7 = pin.settle(rows: [user("a")], at: Self.start)
        #expect(pinned7)
        pin.top = 40
        pin.settle(rows: [reply("b")], at: Self.start)
        #expect(pin.row == nil)
        #expect(pin.top == nil)
    }

    @Test func theRoomUnderTheRowsIsWhatThePinnedRowAndItsReplyDoNotFill() {
        var pin = TranscriptPin()
        // Nothing pinned: no room.
        #expect(pin.room(rowsHeight: 900, visibleHeight: 600) == 0)
        pin.expect(after: [], at: Self.start)
        pin.settle(rows: [user("a")], at: Self.start)
        // Pinned but not laid out yet: no room, so nothing jumps before its place is known.
        #expect(pin.room(rowsHeight: 900, visibleHeight: 600) == 0)
        pin.top = 800
        // The pinned row and what is under it take 100 of the 600 that show.
        #expect(pin.room(rowsHeight: 900, visibleHeight: 600) == 500)
        // The reply has grown past the screen: the room is used up and the transcript follows its newest row again.
        #expect(pin.room(rowsHeight: 1_500, visibleHeight: 600) == 0)
    }
}
