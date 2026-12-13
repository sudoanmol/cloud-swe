import SwiftUI
import Testing

@testable import CloudSWE

struct ScrollGeometryTests {
    /// A 2,000-point transcript in an 800-point scroll view, with a 200-point dock over its bottom and 60 at its top.
    /// The container is what shows between the two, as the Simulator reports it.
    private func geometry(offset: CGFloat) -> ScrollGeometry {
        ScrollGeometry(
            contentOffset: CGPoint(x: 0, y: offset), contentSize: CGSize(width: 400, height: 2_000),
            contentInsets: EdgeInsets(top: 60, leading: 0, bottom: 200, trailing: 0),
            containerSize: CGSize(width: 400, height: 540))
    }

    @Test func theBottomIsWhereTheVisibleAreaStopsAboveTheDock() {
        // The furthest the scroll goes: the content's end sits just above the dock.
        #expect(geometry(offset: 1_400).isAtBottom)
        #expect(geometry(offset: 1_370).isAtBottom)
        // 150 points up, under the dock's height, is reading, not the bottom.
        #expect(!geometry(offset: 1_250).isAtBottom)
    }

    @Test func farFromTheNewestRowIsMoreThanAFewRowsUp() {
        // At the bottom, and a short way up: the arrow back down stays away.
        #expect(!geometry(offset: 1_400).isFar(aboveRowsEnd: 2_000))
        #expect(!geometry(offset: 1_250).isFar(aboveRowsEnd: 2_000))
        // Most of a screen up.
        #expect(geometry(offset: 1_100).isFar(aboveRowsEnd: 2_000))
        #expect(geometry(offset: -60).isFar(aboveRowsEnd: 2_000))
    }

    @Test func theRoomUnderAPinnedMessageIsNotFarFromTheNewestRow() {
        // The rows end at 1,500 and 500 points of empty room follow, so a sent message can sit at the top. Scrolled
        // 300 up from the end, the last row is on screen: nothing to go down to.
        #expect(!geometry(offset: 1_100).isFar(aboveRowsEnd: 1_500))
        // Far enough up that the last row is well off screen.
        #expect(geometry(offset: 500).isFar(aboveRowsEnd: 1_500))
    }

    @Test func theTopIsUnderTheTopInset() {
        #expect(geometry(offset: -60).isAtTop)
        #expect(!geometry(offset: 200).isAtTop)
    }
}
