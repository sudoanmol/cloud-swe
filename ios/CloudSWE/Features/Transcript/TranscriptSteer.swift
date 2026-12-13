import Foundation

/// A message sent into a running turn ("steered"), as the transcript shows it. It is the person's own bubble at the
/// end of the chat from the moment Send is pressed, badged "Steer · waiting to be read" until the model reads it.
/// Then its user entry arrives, carrying the same operation ID (`Entry.Message.Sent`), and takes the bubble's place:
/// under the same row ID badged "Steer" when the server marks it steered, or as a new turn when the run ended before
/// reading it.
nonisolated struct TranscriptSteer: Hashable, Sendable {
    enum State: Hashable, Sendable {
        /// In the outbox: images uploading, the request on its way, or no answer yet and trying again.
        case uploading(done: Int, of: Int)
        case sending
        case noAnswer
        /// The session lists it, not yet read.
        case waiting
        /// The session says the model has it; its entry is on its way.
        case read
        /// The server took it but the session doesn't list it yet, or no longer does. Shown as waiting while the
        /// agent works, since its entry may still come; gone once the run ends without one.
        case unlisted
    }

    let operationId: OperationID
    let text: String
    let images: [AttachmentID]
    let state: State

    var rowID: String { Self.rowID(of: operationId) }

    /// One row ID for a steer while it waits and once its entry arrives, so SwiftUI keeps one row.
    static func rowID(of operation: OperationID) -> String { "steer-\(operation.rawValue)" }

    /// The badge a bubble shows while it has no entry yet; nil hides the bubble.
    func badge(isActive: Bool) -> TranscriptRow.Steer? {
        switch state {
        case .uploading(let done, let total): .uploading(done: done, of: total)
        case .sending: .sending
        case .noAnswer: .noAnswer
        case .waiting: .waiting
        case .read: .read
        case .unlisted: isActive ? .waiting : nil
        }
    }
}

extension TranscriptRow {
    /// The badge under a steered message's bubble. One step down from the bubble's text, in the secondary colour.
    nonisolated enum Steer: Hashable, Sendable {
        case uploading(done: Int, of: Int)
        case sending
        case noAnswer
        case waiting
        case read

        /// "Steer · waiting to be read", as T3 Code words it, and the outbox's states in the same form.
        var label: String {
            switch self {
            case .uploading(let done, let total):
                "Steer · uploading \(total == 1 ? "image" : "images") · \(done) of \(total)"
            case .sending: "Steer · sending…"
            case .noAnswer: "Steer · no answer yet, trying again"
            case .waiting: "Steer · waiting to be read"
            case .read: "Steer"
            }
        }

        /// What VoiceOver says before the text: "You, steer, waiting to be read: …".
        var spoken: String {
            switch self {
            case .uploading(let done, let total): "steer, uploading images, \(done) of \(total)"
            case .sending: "steer, sending"
            case .noAnswer: "steer, no answer yet, trying again"
            case .waiting: "steer, waiting to be read"
            case .read: "steer"
            }
        }

        /// Only a waiting steer can be taken back: the server lists it, and the model hasn't read it.
        var canTakeBack: Bool { self == .waiting }

        /// No answer from the server: said in the colour that asks for attention, as the composer's line did.
        var needsAttention: Bool { self == .noAnswer }
    }
}
