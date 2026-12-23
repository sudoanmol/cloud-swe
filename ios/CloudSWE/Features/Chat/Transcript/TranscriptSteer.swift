import Foundation

/// A message sent into a running turn ("steered"), as the transcript shows it: the person's own bubble at the end of
/// the chat from the moment Send is pressed, badged "Steer · waiting to be read" until the model reads it. Then its
/// user entry arrives, carrying the same operation ID (`Entry.Message.Sent`), and takes the bubble's place: under the
/// same row ID badged "Steer" when the server marks it steered, or as a new turn when the run ended before reading it.
nonisolated struct TranscriptSteer: Hashable, Sendable {
    enum State: Hashable, Sendable {
        /// In the outbox: images uploading, the request on its way, or no answer yet and trying again.
        case uploading(done: Int, of: Int)
        case sending
        case noAnswer
        /// The session lists it, not yet read.
        case waiting
        case read
        /// The server took it but the session doesn't list it yet, or no longer does. Shown as waiting while the
        /// agent works, since its entry may still come; gone once the run ends without one.
        case unlisted

        /// The badge under the bubble.
        var label: String {
            switch self {
            case .uploading(let done, let total):
                "Steer · uploading \(total == 1 ? "image" : "images") · \(done) of \(total)"
            case .sending: "Steer · sending…"
            case .noAnswer: "Steer · no answer yet, trying again"
            case .waiting, .unlisted: "Steer · waiting to be read"
            case .read: "Steer"
            }
        }

        /// What VoiceOver says before the text: "You, steer, waiting to be read: …".
        var spoken: String { label.lowercased().replacing(" · ", with: ", ") }

        /// Only a waiting steer can be taken back: the server lists it, and the model hasn't read it.
        var canTakeBack: Bool { self == .waiting }

        var needsAttention: Bool { self == .noAnswer }
    }

    let operationId: OperationID
    let text: String
    let images: [AttachmentID]
    let state: State

    /// One row ID for a steer while it waits and once its entry arrives, so SwiftUI keeps one row.
    static func rowID(of operation: OperationID) -> String { "steer-\(operation)" }

    /// Its bubble while it has no entry yet.
    func row(isActive: Bool) -> TranscriptRow? {
        if state == .unlisted && !isActive { return nil }
        // The type only matters to the server; the bubble fetches an image by its ID.
        let images = images.map { ImageRef(attachmentId: $0, mediaType: .unknown("image")) }
        return TranscriptRow(
            id: Self.rowID(of: operationId), content: .user(text: text, images: images), entry: nil,
            steer: state == .unlisted ? .waiting : state)
    }
}

nonisolated extension TranscriptRow {
    /// A steered message's operation ID, read back from its row ID.
    var steerOperation: OperationID? {
        guard steer != nil, id.hasPrefix("steer-") else { return nil }
        return OperationID(String(id.dropFirst("steer-".count)))
    }
}
