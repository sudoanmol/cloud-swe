import UIKit

/// A chat on its way, from the moment Send is pressed until the chat it makes takes its place: what the starting
/// screen draws while the server creates the session, provisions its sandbox and accepts the first message.
struct StartingChat {
    enum Stage {
        case creating
        case created(Session)
        case accepted(Session)
    }

    /// The start's outbox item: the creation's operation ID, or the message's when it goes to a chat made earlier
    /// whose first message was refused.
    let id: OperationID
    let text: String
    /// The message's images, drawn from `thumbnails` (or their model copies) since the server has none of them yet.
    let images: [OutboxImage]
    let thumbnails: [AttachmentID: UIImage]
    /// The repository's folder name, such as `cloud-swe`, when one was chosen.
    let folder: String?
    let model: ModelChoice
    var stage: Stage

    init(
        id: OperationID, text: String, images: [OutboxImage], thumbnails: [AttachmentID: UIImage],
        folder: String?, model: ModelChoice, stage: Stage = .creating
    ) {
        self.id = id
        self.text = text
        self.images = images
        self.thumbnails = thumbnails
        self.folder = folder
        self.model = model
        self.stage = stage
    }

    /// The session, once the server has made it.
    var session: Session? {
        switch stage {
        case .creating: nil
        case .created(let session), .accepted(let session): session
        }
    }

    /// True once the first message is accepted: the chat can take over.
    var isAccepted: Bool {
        if case .accepted = stage { true } else { false }
    }

    /// The person's message as the transcript draws it.
    var messageRow: TranscriptRow {
        let refs = images.map { ImageRef(attachmentId: $0.id, mediaType: Open($0.model.mediaType)) }
        return TranscriptRow(id: "starting-message", content: .user(text: text, images: refs), entry: nil)
    }

    /// The person's message, then the line saying the sandbox is starting.
    var rows: [TranscriptRow] {
        [messageRow, TranscriptRow(id: "starting-status", content: .status(.starting), entry: nil)]
    }

    /// The title pill's words: the session's title as soon as the server has one, "New chat" until then.
    func title(live: Session?) -> String {
        live?.title ?? session?.title ?? "New chat"
    }

    /// The status line under the title: "Starting · cloud-swe", as `ChatHeaderStatus.line` writes a chat's.
    var statusLine: String {
        ["Starting", folder].compactMap(\.self).joined(separator: " · ")
    }

    /// One of the message's images: its composer thumbnail, or one made from its model copy.
    func image(_ ref: ImageRef) async throws -> UIImage {
        if let thumbnail = thumbnails[ref.attachmentId] { return thumbnail }
        guard let image = images.first(where: { $0.id == ref.attachmentId }),
            let made = await ComposerImageMaker.thumbnail(of: image.model.data)
        else { throw ComposerImageError.unreadable }
        return UIImage(cgImage: made)
    }

    /// The real chat can take over without a spinner or a blank transcript: its store holds the session and the
    /// first entries, or a refusal that the chat screen itself explains.
    static func canHandOver(to store: ConversationStore) -> Bool {
        switch store.connection {
        case .refused, .signedOut: return true
        case .idle, .connecting, .live, .reconnecting: return store.session != nil && !store.entries.isEmpty
        }
    }

    /// How long a created and accepted chat waits for its first entries before it takes over anyway, so the starting
    /// screen never outstays a stream that is slow to fill.
    static let handOverLimit: Duration = .seconds(10)
}
