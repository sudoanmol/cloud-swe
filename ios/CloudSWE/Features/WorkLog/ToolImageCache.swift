import SwiftUI
import UIKit

/// The images a tool returned, fetched once each and kept in memory while the screen shows them. A tool's images are
/// attachments of its session, so they are read with the model copy's route and never written anywhere.
@Observable
final class ToolImageCache {
    private let service: any CloudService
    private let session: SessionID
    private var images: [AttachmentID: UIImage] = [:]

    init(service: any CloudService, session: SessionID) {
        self.service = service
        self.session = session
    }

    /// The image's bytes, decoded. A second read of the same image answers from memory.
    func image(_ ref: ImageRef) async throws -> UIImage {
        if let image = images[ref.attachmentId] { return image }
        let bytes = try await service.attachment(ref.attachmentId, in: session, original: false)
        guard let image = UIImage(data: bytes.data) else { throw ToolImageError.unreadable }
        images[ref.attachmentId] = image
        return image
    }
}

/// The bytes were not an image this phone can draw.
nonisolated enum ToolImageError: Error, Equatable {
    case unreadable
}
