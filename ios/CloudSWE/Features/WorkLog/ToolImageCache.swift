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

/// One image a tool returned: its placeholder keeps the row's height steady until the bytes arrive.
struct ToolImageView: View {
    let ref: ImageRef
    let cache: ToolImageCache?

    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
            } else if failed {
                VStack(spacing: DSSpacing.xs) {
                    Image(systemName: "photo.badge.exclamationmark")
                        .font(.system(size: 22, weight: .regular))
                        .accessibilityHidden(true)
                    Text("Couldn't load this image")
                        .font(DSType.footnote)
                }
                .foregroundStyle(DSColor.textSecondary)
                .frame(maxWidth: .infinity)
                .aspectRatio(16.0 / 9.0, contentMode: .fit)
                .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.xl))
            } else {
                RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous)
                    .fill(DSColor.surfaceSubtle)
                    .aspectRatio(16.0 / 9.0, contentMode: .fit)
                    .overlay { ProgressView() }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous)
                .strokeBorder(DSColor.separator, lineWidth: DSSize.hairline)
        }
        .accessibilityLabel("Image the tool returned")
        .task(id: ref.attachmentId) {
            guard let cache else { return }
            do {
                image = try await cache.image(ref)
            } catch is CancellationError {
            } catch {
                failed = true
            }
        }
    }
}
