import Foundation
import Observation
import UIKit

/// One image in the composer. It gets its attachment ID once, when it is picked or restored, and keeps it until sent.
struct ComposerImage: Identifiable, Equatable {
    enum State: Equatable {
        /// Being read from Photos, made into its model copy, or fetched back from the server.
        case loading
        case ready(OutboxImage)
        case failed
    }

    let id: AttachmentID
    var state: State
    var thumbnail: UIImage?

    var upload: OutboxImage? {
        if case .ready(let image) = state { image } else { nil }
    }
}

/// What is typed in the composer: the text and the images above it.
struct ComposerDraft: Equatable {
    var text = ""
    var images: [ComposerImage] = []

    var trimmedText: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    var isEmpty: Bool { trimmedText.isEmpty && images.isEmpty }

    /// The pill's line: the text's first line, then the image count ("Here is the 429 body · 2 images").
    var summary: String {
        let firstLine = trimmedText.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? ""
        let count = images.count
        let photos = count == 0 ? nil : count == 1 ? "1 image" : "\(count) images"
        return [firstLine.isEmpty ? nil : firstLine, photos].compactMap(\.self).joined(separator: " · ")
    }
}

/// An earlier message being edited. Sending asks first, then rewinds before it and sends the new text.
struct ComposerEdit: Equatable {
    let entry: EntryID
    /// How many messages after it the rewind removes, for the confirmation.
    let laterMessages: Int
    /// The draft the composer held before the edit began; it comes back when the edit ends.
    let stashed: ComposerDraft
    /// Set when a refused rewind brings the edit back, and reused if it is confirmed again.
    var rewindOperation: OperationID?
}

/// Everything the composer keeps for one chat.
struct ComposerSaved: Equatable {
    var draft = ComposerDraft()
    /// A draft set aside when a waiting message was taken back over it ("Draft kept · Tap to restore").
    var kept: ComposerDraft?
    var edit: ComposerEdit?
}

/// The composers' drafts, per chat, in memory. Whoever owns the chat screens holds one, so a draft survives leaving a
/// chat and coming back to it.
final class ComposerDrafts {
    nonisolated enum Key: Hashable, Sendable {
        case newChat
        case session(SessionID)
    }

    /// What one chat's composer keeps, each part observed on its own. A keystroke changes only `draft`, so it
    /// redraws the composer and not the chat's transcript, which reads only `edit`: when every chat's drafts were
    /// one observed table, typing a letter rebuilt the whole chat.
    @Observable
    final class Slot {
        var draft = ComposerDraft()
        var kept: ComposerDraft?
        var edit: ComposerEdit?
    }

    private var slots: [Key: Slot] = [:]

    func slot(_ key: Key) -> Slot {
        if let slot = slots[key] { return slot }
        let slot = Slot()
        slots[key] = slot
        return slot
    }

    subscript(key: Key) -> ComposerSaved {
        get {
            let slot = slot(key)
            return ComposerSaved(draft: slot.draft, kept: slot.kept, edit: slot.edit)
        }
        set {
            let slot = slot(key)
            if slot.draft != newValue.draft { slot.draft = newValue.draft }
            if slot.kept != newValue.kept { slot.kept = newValue.kept }
            if slot.edit != newValue.edit { slot.edit = newValue.edit }
        }
    }
}

/// A message ready to go, with its operation ID made once. The new-chat screen gets one of these and sends it with
/// `Outbox.send(submission.request(mode:), images: submission.images, to:)` after creating the session.
nonisolated struct ComposerSubmission: Hashable, Sendable {
    let operationId: OperationID
    let text: String
    let images: [OutboxImage]

    func request(mode: MessageMode) -> SubmitMessageRequest {
        SubmitMessageRequest(
            operationId: operationId, mode: mode, text: text, attachments: images.isEmpty ? nil : images.map(\.id))
    }
}

/// A message on its way to the server, as the line above the composer shows it.
nonisolated struct ComposerSending: Hashable, Sendable, Identifiable {
    enum Status: Hashable, Sendable {
        case uploading(done: Int, of: Int)
        case sending
        /// No answer yet; the outbox is trying again with the same operation ID.
        case noAnswer
        /// An edit's rewind, before its message goes.
        case goingBack
    }

    let id: OperationID
    let text: String
    let status: Status

    /// "Sending…", "Uploading images · 1 of 3", "No answer from the server. Trying again.", "Going back…"
    var line: String {
        switch status {
        case .uploading(let done, let total): "Uploading \(total == 1 ? "image" : "images") · \(done) of \(total)"
        case .sending: "Sending…"
        case .noAnswer: "No answer from the server. Trying again."
        case .goingBack: "Going back…"
        }
    }
}

/// What the composer needs from the chat it sits in, as plain values. The new-chat screen passes `.newChat`.
nonisolated struct ComposerContext: Equatable, Sendable {
    /// Where messages go; nil before the chat exists.
    var conversation: ConversationRef?
    /// The run the agent is working on, while it works. Stop cancels it, and a message sent meanwhile steers, or queues from the send button's menu.
    var activeRun: RunID?
    /// True once a stop was asked for and the run hasn't ended yet.
    var isStopping = false
    /// The session can't take a `reject` message now: a run is going, messages wait for the model, or a message's
    /// admission is still being settled (`uncertain`, which the server finishes on the next message request). A
    /// message sent now steers instead of being refused with `session_busy`.
    var isBusy = false
    /// The messages waiting for the model (`Session.pending`).
    var pending: [PendingInput] = []

    static let newChat = ComposerContext()

    init(conversation: ConversationRef? = nil, activeRun: RunID? = nil, isStopping: Bool = false, pending: [PendingInput] = []) {
        self.conversation = conversation
        self.activeRun = activeRun
        self.isStopping = isStopping
        self.pending = pending
        isBusy = activeRun != nil || !pending.isEmpty
    }

    init(session: Session) {
        conversation = ConversationRef(session: session.id, conversation: session.activeConversationId)
        pending = session.pending
        switch session.run {
        case .running(let run): activeRun = run
        case .retrying(let retrying): activeRun = retrying.runId
        case .cancelling(let run):
            activeRun = run
            isStopping = true
        default: activeRun = nil
        }
        let settling = if case .uncertain = session.run { true } else { false }
        isBusy = activeRun != nil || !pending.isEmpty || settling
    }

    /// The waiting messages the person can still take back: the ones the model hasn't picked up.
    var waiting: [PendingInput] {
        pending.filter { $0.status.known != .running }
    }
}
