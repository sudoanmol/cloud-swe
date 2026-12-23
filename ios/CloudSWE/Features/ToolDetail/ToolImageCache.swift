import SwiftUI
import UIKit

/// The images a tool returned or a message sent, fetched once each and kept in memory while the screen shows them,
/// at the size the screen draws them: a thumbnail's few hundred pixels, not the model copy's 2,576. They are
/// attachments of their session, so they are read with the model copy's route and never written anywhere. The cache
/// is bounded by the decoded bytes it holds, and the system empties it when memory runs short.
@Observable
final class ToolImageCache {
    /// A 56 pt thumbnail on a 3x screen.
    nonisolated static let thumbnailPixels = 168

    private let service: any CloudService
    private let session: SessionID
    @ObservationIgnored private let images: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.totalCostLimit = 48 * 1024 * 1024
        return cache
    }()

    init(service: any CloudService, session: SessionID) {
        self.service = service
        self.session = session
    }

    /// The image, scaled so its shorter side is about `shorterSide` pixels. A second read at the same size answers
    /// from memory; the downsampling runs off the main actor.
    func image(_ ref: ImageRef, shorterSide: Int = ToolImageCache.thumbnailPixels) async throws -> UIImage {
        let key = "\(ref.attachmentId.rawValue)@\(shorterSide)" as NSString
        if let image = images.object(forKey: key) { return image }
        let bytes = try await service.attachment(ref.attachmentId, in: session, original: false)
        guard let image = await Self.downsample(bytes.data, shorterSide: shorterSide) else {
            throw URLError(.cannotDecodeContentData)
        }
        images.setObject(image, forKey: key, cost: Int(image.size.width * image.size.height) * 4)
        return image
    }

    @concurrent
    private nonisolated static func downsample(_ data: Data, shorterSide: Int) async -> UIImage? {
        ImageDownsampler.downsample(data, shorterSide: shorterSide)
    }
}

/// Decodes an image straight to the size it will be drawn at. A model copy can be 2,576 px (about 26 MB decoded), and
/// a 56 pt thumbnail needs a few hundred pixels of it.
nonisolated enum ImageDownsampler {
    /// The image, scaled down so its shorter side is about `shorterSide` pixels, never up: a thumbnail fills a square
    /// and a detail view its width, so a tall screenshot limited by its longer side would be stretched blurry.
    /// Nil when the bytes aren't an image. Runs on the calling thread: call it off the main actor.
    static func downsample(_ data: Data, shorterSide: Int) -> UIImage? {
        guard let image = UIImage(data: data) else { return nil }
        let scale = CGFloat(shorterSide) / min(image.size.width, image.size.height)
        guard scale < 1 else { return image.preparingForDisplay() }
        return image.preparingThumbnail(of: image.size.applying(CGAffineTransform(scaleX: scale, y: scale)))
    }
}

/// One image a tool returned: its placeholder keeps the row's height steady until the bytes arrive.
struct ToolImageView: View {
    let ref: ImageRef
    let cache: ToolImageCache?

    @State private var image: UIImage?
    @State private var failed = false
    @State private var width: CGFloat = 0
    @Environment(\.displayScale) private var displayScale

    /// The pixels the image needs across its width, rounded up to 256 so a small resize doesn't load it again. Zero
    /// until the view has a width.
    private var pixels: Int {
        guard width > 0 else { return 0 }
        return Int((width * displayScale / 256).rounded(.up)) * 256
    }

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
            } else {
                DSColor.surfaceSubtle
                    .aspectRatio(16.0 / 9.0, contentMode: .fit)
                    .overlay { if failed { failure } else { ProgressView() } }
            }
        }
        .clipShape(.rect(cornerRadius: DSRadius.block, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                .strokeBorder(DSColor.separator, lineWidth: DSSize.hairline)
        }
        .accessibilityLabel("Image the tool returned")
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .task(id: pixels) {
            guard let cache, pixels > 0 else { return }
            do {
                image = try await cache.image(ref, shorterSide: pixels)
            } catch is CancellationError {
            } catch {
                failed = true
            }
        }
    }

    private var failure: some View {
        VStack(spacing: DSSpacing.sm) {
            DSSymbol(name: "photo.badge.exclamationmark", size: 22, weight: .regular)
            Text("Couldn't load this image")
                .font(DSType.footnote)
        }
        .foregroundStyle(DSColor.textSecondary)
    }
}
