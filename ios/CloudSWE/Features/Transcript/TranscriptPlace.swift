import SwiftUI

/// Where the person was in a chat's transcript and which rows they had opened. The chat's model keeps it, so leaving
/// a chat and coming back shows what they left instead of the newest row.
nonisolated struct TranscriptPlace: Equatable, Sendable {
    /// A spot in the transcript: the row at the top of what showed, and how far above that top the row starts. A
    /// row and a distance, not a scroll offset: an offset means nothing once rows above it load or change height.
    struct Anchor: Equatable, Sendable {
        let row: String
        let above: CGFloat
    }

    /// Nil while the transcript follows its newest row: it opens at the end, as a chat never opened does.
    var anchor: Anchor?
    /// The rows opened in place: a thought, a group of calls, a finished turn's work.
    var expanded: Set<String> = []
}

/// What the transcript measures of its own scroll, written on every frame of a scroll and read only when a place is
/// saved, restored or held. A plain class in the view's state, so writing to it redraws nothing.
final class TranscriptScrollTrack {
    /// Where each row now drawn starts and ends in the content. A lazy stack draws only the rows near the screen.
    var frames: [String: ClosedRange<CGFloat>] = [:]
    /// The scroll view's content offset, which rests at `-topInset` at the top (the header covers that much).
    var offset: CGFloat = 0
    var topInset: CGFloat = 0

    /// The spot at the top of what shows, under the header. Nil before any row is measured.
    var anchor: TranscriptPlace.Anchor? {
        Self.anchor(frames: frames, visibleTop: offset + topInset)
    }

    /// Whether any drawn row is on screen. A lazy stack keeps rows drawn just off it, so a drawn row alone doesn't say.
    func showsRow(visibleHeight: CGFloat) -> Bool {
        let top = offset + topInset
        return frames.values.contains { $0.upperBound > top && $0.lowerBound < top + visibleHeight }
    }

    /// What to hand `ScrollPosition.scrollTo(y:)` to put a spot back at the top of what shows. That call counts
    /// from under the top inset, not from the content offset: 0 is the transcript's start under the header. Nil
    /// until the spot's row is drawn.
    func scrollY(for anchor: TranscriptPlace.Anchor) -> CGFloat? {
        frames[anchor.row].map { $0.lowerBound + anchor.above }
    }

    /// The first row that reaches below the top of what shows: the one the person was reading the top of.
    nonisolated static func anchor(
        frames: [String: ClosedRange<CGFloat>], visibleTop: CGFloat
    ) -> TranscriptPlace.Anchor? {
        frames.filter { $0.value.upperBound > visibleTop }
            .min { $0.value.lowerBound < $1.value.lowerBound }
            .map { TranscriptPlace.Anchor(row: $0.key, above: visibleTop - $0.value.lowerBound) }
    }
}

extension ScrollGeometry {
    /// Scrolled to within a short distance of the end. The container is only the part that shows, between the header
    /// and whatever is docked over the bottom (the composer, the keyboard), and the offset starts under the top
    /// inset: measured on the Simulator, a 1,069-point chat rests at 365 with a 566-point container under a
    /// 138-point header.
    var isAtBottom: Bool {
        contentOffset.y + contentInsets.top + containerSize.height >= contentSize.height - 40
    }

    /// Scrolled up by more than a few rows from the last one: far enough that getting back down is a chore. Measured
    /// to where the rows end, not the content: the room under a message held at the top is empty, so the last row
    /// can be on screen with a screenful of content still below.
    func isFar(aboveRowsEnd rowsEnd: CGFloat) -> Bool {
        contentOffset.y + contentInsets.top + containerSize.height < min(rowsEnd, contentSize.height) - 240
    }

    /// Scrolled to within a short distance of the start.
    var isAtTop: Bool { contentOffset.y <= -contentInsets.top + 40 }
}
