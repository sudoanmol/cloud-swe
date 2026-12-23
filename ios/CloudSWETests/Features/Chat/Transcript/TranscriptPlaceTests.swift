import CoreGraphics
import Testing

@testable import CloudSWE

struct TranscriptPlaceTests {
    /// Three rows one after another: a message, a long answer and a short one.
    private static let frames: [String: ClosedRange<CGFloat>] = ["u-1": 16...120, "r-2": 120...900, "r-3": 900...980]

    @Test func theSpotIsTheRowAtTheTopOfWhatShowsAndHowFarInItIs() {
        // Half-way down the long answer: its start is 300 points above the top of what shows.
        let spot = TranscriptScrollTrack.anchor(frames: Self.frames, visibleTop: 420)
        #expect(spot == TranscriptPlace.Anchor(row: "r-2", above: 300))
    }

    @Test func aRowThatEndsExactlyAtTheTopIsNotTheSpot() {
        let spot = TranscriptScrollTrack.anchor(frames: Self.frames, visibleTop: 120)
        #expect(spot == TranscriptPlace.Anchor(row: "r-2", above: 0))
    }

    @Test func aboveTheFirstRowTheSpotIsThatRowWithRoomOverIt() {
        // At the very top the first row starts under the stack's padding, so it starts below the top of what shows.
        let spot = TranscriptScrollTrack.anchor(frames: Self.frames, visibleTop: 0)
        #expect(spot == TranscriptPlace.Anchor(row: "u-1", above: -16))
    }

    @Test func thereIsNoSpotBeforeAnyRowIsMeasuredOrPastTheLastOne() {
        #expect(TranscriptScrollTrack.anchor(frames: [:], visibleTop: 0) == nil)
        #expect(TranscriptScrollTrack.anchor(frames: Self.frames, visibleTop: 2_000) == nil)
    }

    @Test func aRowDrawnJustOffScreenIsNotShown() {
        let track = TranscriptScrollTrack()
        #expect(!track.showsRow(visibleHeight: 600))
        track.frames = Self.frames
        track.topInset = 121
        track.offset = 379
        #expect(track.showsRow(visibleHeight: 600))
        // Left past the end of the rows, as when they turned out shorter than the stack had guessed (ANM-63).
        track.offset = 1_379
        #expect(!track.showsRow(visibleHeight: 600))
    }

    @Test func goingBackAimsAtTheSameSpotOnceItsRowIsMeasuredAgain() {
        let track = TranscriptScrollTrack()
        let spot = TranscriptPlace.Anchor(row: "r-2", above: 300)
        // A lazy stack measures only the rows it draws.
        #expect(track.scrollY(for: spot) == nil)
        // The row now starts lower, as when a row above it was opened: the spot moves with it.
        track.frames["r-2"] = 200...980
        #expect(track.scrollY(for: spot) == 500)
        // The offset counts from the header's inset, so the top of what shows is the offset plus the inset.
        track.topInset = 121
        track.offset = 379
        #expect(track.anchor == spot)
    }
}
