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
            throw ToolImageError.unreadable
        }
        images.setObject(image, forKey: key, cost: Int(image.size.width * image.size.height) * 4)
        return image
    }

    @concurrent
    private nonisolated static func downsample(_ data: Data, shorterSide: Int) async -> UIImage? {
        ImageDownsampler.downsample(data, shorterSide: shorterSide)
    }
}

/// The bytes were not an image this phone can draw.
nonisolated enum ToolImageError: Error, Equatable {
    case unreadable
}

/// One image a tool returned: its placeholder keeps the row's height steady until the bytes arrive.
struct ToolImageView: View {
    private enum LoadState {
        case loading
        case loaded(UIImage)
        case failed
    }

    let ref: ImageRef
    let cache: ToolImageCache?

    @State private var loadState: LoadState = .loading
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
            switch loadState {
            case .loaded(let image):
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
            case .failed:
                VStack(spacing: DSSpacing.sm) {
                    Image(systemName: "photo.badge.exclamationmark")
                        .font(.system(size: 22, weight: .regular))
                        .accessibilityHidden(true)
                    Text("Couldn't load this image")
                        .font(DSType.footnote)
                }
                .foregroundStyle(DSColor.textSecondary)
                .frame(maxWidth: .infinity)
                .aspectRatio(16.0 / 9.0, contentMode: .fit)
                .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.block))
            case .loading:
                RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                    .fill(DSColor.surfaceSubtle)
                    .aspectRatio(16.0 / 9.0, contentMode: .fit)
                    .overlay { ProgressView() }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                .strokeBorder(DSColor.separator, lineWidth: DSSize.hairline)
        }
        .accessibilityLabel("Image the tool returned")
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .task(id: LoadKey(id: ref.attachmentId, pixels: pixels, cache: cache.map(ObjectIdentifier.init))) {
            guard let cache, pixels > 0 else { return }
            if case .failed = loadState { loadState = .loading }
            do {
                loadState = .loaded(try await cache.image(ref, shorterSide: pixels))
            } catch is CancellationError {
            } catch {
                loadState = .failed
            }
        }
    }
}

/// What a load depends on. The sheet makes its cache when it appears, so an image asks again once the cache is there.
private struct LoadKey: Hashable {
    let id: AttachmentID
    let pixels: Int
    let cache: ObjectIdentifier?
}
