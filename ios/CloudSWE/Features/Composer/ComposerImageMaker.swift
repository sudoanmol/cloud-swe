import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A picked image made ready to send: the copy the model reads, the full-size original when it fits, and a small
/// thumbnail for the composer.
nonisolated struct ComposerImageFiles: Sendable {
    let model: OutboxImageFile
    let original: OutboxImageFile?
    let thumbnail: CGImage
}

nonisolated enum ComposerImageError: Error {
    /// The bytes are not an image ImageIO can read.
    case unreadable
    /// No JPEG small enough for the model copy could be made.
    case tooLarge

    var message: String {
        switch self {
        case .unreadable: "That image couldn't be read. Try another one."
        case .tooLarge: "That image is too large to send. Try a smaller one."
        }
    }
}

/// Makes the files the server takes from any image Photos hands over (HEIC included), within `AttachmentLimits`:
/// the model copy at most 2,576 px on its longer side and 5 MiB, as PNG when the image has transparency and fits,
/// otherwise JPEG; the original as PNG or JPEG at full size, without its location, and only when it is 20 MiB or less.
nonisolated enum ComposerImageMaker {
    static let thumbnailEdge = 192

    @concurrent
    static func make(from data: Data) async throws -> ComposerImageFiles {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
            let thumbnail = downscaled(source, edge: thumbnailEdge)
        else { throw ComposerImageError.unreadable }
        return ComposerImageFiles(model: try modelCopy(source), original: original(source), thumbnail: thumbnail)
    }

    /// A thumbnail of bytes already on the server, which are sent again unchanged.
    @concurrent
    static func thumbnail(of data: Data) async -> CGImage? {
        CGImageSourceCreateWithData(data as CFData, nil).flatMap { downscaled($0, edge: thumbnailEdge) }
    }

    private static func modelCopy(_ source: CGImageSource) throws -> OutboxImageFile {
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] ?? [:]
        let width = properties[kCGImagePropertyPixelWidth] as? Int ?? 0
        let height = properties[kCGImagePropertyPixelHeight] as? Int ?? 0
        let hasAlpha = properties[kCGImagePropertyHasAlpha] as? Bool ?? false

        var edge = min(max(width, height, 1), AttachmentLimits.modelEdge)
        while edge >= 64 {
            guard let image = downscaled(source, edge: edge) else { throw ComposerImageError.unreadable }
            if hasAlpha {
                let png = file(.png, limit: AttachmentLimits.modelBytes) { CGImageDestinationAddImage($0, image, nil) }
                if let png { return png }
            }
            for quality in [0.85, 0.7, 0.55] {
                let options = [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary
                let jpeg = file(.jpeg, limit: AttachmentLimits.modelBytes) {
                    CGImageDestinationAddImage($0, image, options)
                }
                if let jpeg { return jpeg }
            }
            edge = edge * 3 / 4
        }
        throw ComposerImageError.tooLarge
    }

    /// The full-size image re-encoded with its location removed, or nil when it is over the original's limit.
    private static func original(_ source: CGImageSource) -> OutboxImageFile? {
        let isPNG = CGImageSourceGetType(source) as String? == UTType.png.identifier
        var options: [CFString: Any] = [kCGImagePropertyGPSDictionary: kCFNull as Any]
        if !isPNG { options[kCGImageDestinationLossyCompressionQuality] = 0.9 }
        return file(isPNG ? .png : .jpeg, limit: AttachmentLimits.originalBytes) {
            CGImageDestinationAddImageFromSource($0, source, 0, options as CFDictionary)
        }
    }

    /// One encoded image, or nil when it can't be made or is over `limit` bytes.
    private static func file(
        _ type: ImageMediaType, limit: Int, adding add: (CGImageDestination) -> Void
    ) -> OutboxImageFile? {
        let output = NSMutableData()
        let uti: UTType = type == .png ? .png : .jpeg
        guard let destination = CGImageDestinationCreateWithData(output, uti.identifier as CFString, 1, nil) else {
            return nil
        }
        add(destination)
        guard CGImageDestinationFinalize(destination), output.length <= limit else { return nil }
        return OutboxImageFile(data: output as Data, mediaType: type)
    }

    /// The image upright, at most `edge` pixels on its longer side. Never scales up.
    private static func downscaled(_ source: CGImageSource, edge: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: edge,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}
