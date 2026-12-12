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

    @Test func farFromTheBottomIsMoreThanAFewRowsUp() {
        // At the bottom, and a short way up: the arrow back down stays away.
        #expect(!geometry(offset: 1_400).isFarFromBottom)
        #expect(!geometry(offset: 1_250).isFarFromBottom)
        // Most of a screen up.
        #expect(geometry(offset: 1_100).isFarFromBottom)
        #expect(geometry(offset: -60).isFarFromBottom)
    }

    @Test func theTopIsUnderTheTopInset() {
        #expect(geometry(offset: -60).isAtTop)
        #expect(!geometry(offset: 200).isAtTop)
    }
}
