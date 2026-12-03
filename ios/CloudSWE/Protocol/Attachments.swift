import Foundation

/// The image types the server takes. An upload's `Content-Type` is one of these; responses read it through `Open`.
nonisolated enum ImageMediaType: String, Hashable, Sendable, Codable, CaseIterable {
    case png = "image/png"
    case jpeg = "image/jpeg"
    case gif = "image/gif"
    case webp = "image/webp"
}

/// `ATTACHMENT_LIMITS`. The app makes the model copy within `modelEdge` pixels on its longer side.
nonisolated enum AttachmentLimits {
    static let modelBytes = 5 * 1024 * 1024
    static let modelEdge = 2576
    static let originalBytes = 20 * 1024 * 1024
    static let perMessage = 5
}

/// The answer to `PUT …/attachments/:attachmentId` and `…/original`: 201, or 200 when a retry finds it stored.
nonisolated struct Attachment: Hashable, Sendable, Codable, Identifiable {
    let id: AttachmentID
    let mediaType: Open<ImageMediaType>
    let bytes: Int
}

/// An image in a message or a tool's result. Its bytes are at `GET …/attachments/:attachmentId`.
nonisolated struct ImageRef: Hashable, Sendable, Codable {
    let attachmentId: AttachmentID
    let mediaType: Open<ImageMediaType>
}
