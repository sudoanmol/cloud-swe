import SwiftUI

/// The message the person just sent, held at the top of the screen. Its reply then grows into the empty room under
/// it without anything moving, as in a messaging app where a question stays put while its answer is written. Once
/// the reply is taller than the screen the transcript goes back to keeping its newest row in view.
nonisolated struct TranscriptPin: Equatable, Sendable {
    /// How long a sent message may take to reach the transcript and still be pinned. One that arrives later was
    /// held up, and the person has moved on.
    static let patience: TimeInterval = 30

    /// A send from this screen that should pin its message when it lands.
    struct Request: Equatable, Sendable {
        /// The newest message of the person's when they sent: the one to pin is a newer one.
        let after: String?
        let at: Date
    }

    var request: Request?
    /// The pinned message's row.
    private(set) var row: String?
    /// Where that row starts in the stack of rows. Nil until it has been laid out.
    var top: CGFloat?

    /// Asks for the next message of the person's to be pinned.
    mutating func expect(after rows: [TranscriptRow], at date: Date) {
        request = Request(after: Self.lastSent(in: rows), at: date)
    }

    /// Pins the message a send was waiting for, once it is among the rows, and lets go of a pinned row that is gone,
    /// as after an edit. Returns true when a new row was pinned.
    @discardableResult
    mutating func settle(rows: [TranscriptRow], at date: Date) -> Bool {
        if let row, !rows.contains(where: { $0.id == row }) {
            self.row = nil
            top = nil
        }
        guard let request, let sent = Self.lastSent(in: rows), sent != request.after else { return false }
        self.request = nil
        guard date.timeIntervalSince(request.at) <= Self.patience else { return false }
        row = sent
        top = nil
        return true
    }

    /// The empty room to leave under the rows, so the pinned row can sit at the top of what is visible: what the
    /// rows from the pinned one down don't fill.
    func room(rowsHeight: CGFloat, visibleHeight: CGFloat) -> CGFloat {
        guard row != nil, let top, visibleHeight > 0 else { return 0 }
        return max(0, visibleHeight - (rowsHeight - top))
    }

    /// The newest message of the person's that started a turn. A steer is sent into a turn already going and lands
    /// at the end of it, so it is never pinned.
    private static func lastSent(in rows: [TranscriptRow]) -> String? {
        rows.last {
            if case .user = $0.content { $0.steer == nil } else { false }
        }?.id
    }
}

/// How tall the transcript's rows are, and how much of the transcript shows between the header and the dock.
/// Both change on every streamed word. The chat's own body never reads them, so rows growing redraw only `PinRoom`:
/// kept in the chat's state, each word drew the whole chat a second time.
@Observable
final class TranscriptHeights {
    var rows: CGFloat = 0
    var visible: CGFloat = 0
}

/// The room that lets a message just sent sit at the top with its reply still short.
struct PinRoom: View {
    let pin: TranscriptPin
    let heights: TranscriptHeights

    var body: some View {
        Color.clear
            .frame(height: pin.room(rowsHeight: heights.rows, visibleHeight: heights.visible))
            .accessibilityHidden(true)
    }
}
