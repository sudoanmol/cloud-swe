import Foundation

/// A message sent into a running turn ("steered"), as the transcript shows it. It is the person's own bubble at the
/// end of the chat from the moment Send is pressed, badged "Steer · waiting to be read" until the model reads it.
/// Then its user entry arrives and takes the bubble's place under the same row ID, badged "Steer".
///
/// The server's entries don't say how a message was sent, nor carry its operation ID, so the entry is found by its
/// text: the first message of the person's after `after` with the same text. Only steers this phone sent, or saw
/// waiting, since the app launched are known, so a steer read before that shows as a plain message.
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
    /// The newest entry when it was sent or first seen. Its own entry comes later; nil scans the whole chat.
    let after: EntryID?
    let state: State

    var rowID: String { "steer-\(operationId.rawValue)" }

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

    /// Which entry each steer became, by its operation ID. Steers are matched in the order sent, each to the first
    /// unclaimed message of the person's after its `after` entry with the same text. When `after` isn't loaded (the
    /// chat reconnected far past it) the whole chat is searched.
    static func entries(of steers: [TranscriptSteer], in entries: [Entry]) -> [EntryID: OperationID] {
        var claimed: [EntryID: OperationID] = [:]
        for steer in steers {
            let start = steer.after.flatMap { after in entries.firstIndex { $0.id == after }.map { $0 + 1 } } ?? 0
            let text = steer.text.trimmingCharacters(in: .whitespacesAndNewlines)
            let match = entries[start...].first { entry in
                guard claimed[entry.id] == nil, !entry.isServerWritten, let sent = entry.sentText else { return false }
                return sent.trimmingCharacters(in: .whitespacesAndNewlines) == text
            }
            if let match { claimed[match.id] = steer.operationId }
        }
        return claimed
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

nonisolated fileprivate extension Entry {
    /// The text of a message the person (or the server) sent.
    var sentText: String? {
        guard case .message(let message) = body, message.role.known == .user else { return nil }
        return message.content.compactMap { block -> String? in
            if case .text(let text) = block, !text.isEmpty { text } else { nil }
        }.joined(separator: "\n\n")
    }
}
