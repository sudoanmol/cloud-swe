import CoreGraphics
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers

/// A picked image made ready to send: the copy the model reads, the full-size original when it fits, and a small
/// thumbnail for the composer.
nonisolated struct ComposerImageFiles: Sendable {
    let model: OutboxImageFile
    let original: OutboxImageFile?
    let thumbnail: CGImage
}

nonisolated enum ComposerImageError: Error, Equatable {
    /// The bytes are not an image ImageIO can read.
    case unreadable
    /// No JPEG small enough for the model copy could be made.
    case tooLarge
}

/// Makes the files the server takes from any image Photos hands over (HEIC included), within `AttachmentLimits`:
/// the model copy at most 2,576 px on its longer side and 5 MiB, as PNG when the image has transparency and fits,
/// otherwise JPEG; the original as PNG or JPEG at full size, without its location, and only when it is 20 MiB or less.
nonisolated enum ComposerImageMaker {
    static let thumbnailEdge = 192

    @concurrent
    static func make(from data: Data) async throws -> ComposerImageFiles {
        try makeNow(from: data)
    }

    static func makeNow(from data: Data) throws -> ComposerImageFiles {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0,
            let thumbnail = downscaled(source, edge: thumbnailEdge)
        else { throw ComposerImageError.unreadable }
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] ?? [:]
        let width = properties[kCGImagePropertyPixelWidth] as? Int ?? 0
        let height = properties[kCGImagePropertyPixelHeight] as? Int ?? 0
        let hasAlpha = properties[kCGImagePropertyHasAlpha] as? Bool ?? false
        return ComposerImageFiles(
            model: try modelCopy(source, longerSide: max(width, height), hasAlpha: hasAlpha),
            original: original(source, isPNG: CGImageSourceGetType(source) as String? == UTType.png.identifier),
            thumbnail: thumbnail)
    }

    private static func modelCopy(_ source: CGImageSource, longerSide: Int, hasAlpha: Bool) throws -> OutboxImageFile {
        var edge = min(max(longerSide, 1), AttachmentLimits.modelEdge)
        while edge >= 64 {
            guard let image = downscaled(source, edge: edge) else { throw ComposerImageError.unreadable }
            if hasAlpha, let png = encode(image, as: .png), png.count <= AttachmentLimits.modelBytes {
                return OutboxImageFile(data: png, mediaType: .png)
            }
            for quality in [0.85, 0.7, 0.55] {
                if let jpeg = encode(image, as: .jpeg, quality: quality), jpeg.count <= AttachmentLimits.modelBytes {
                    return OutboxImageFile(data: jpeg, mediaType: .jpeg)
                }
            }
            edge = edge * 3 / 4
        }
        throw ComposerImageError.tooLarge
    }

    /// The full-size image re-encoded with its location removed, or nil when it is over the original's limit.
    private static func original(_ source: CGImageSource, isPNG: Bool) -> OutboxImageFile? {
        let type: UTType = isPNG ? .png : .jpeg
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil) else {
            return nil
        }
        var options: [CFString: Any] = [kCGImagePropertyGPSDictionary: kCFNull as Any]
        if !isPNG { options[kCGImageDestinationLossyCompressionQuality] = 0.9 }
        CGImageDestinationAddImageFromSource(destination, source, 0, options as CFDictionary)
        guard CGImageDestinationFinalize(destination), output.length <= AttachmentLimits.originalBytes else { return nil }
        return OutboxImageFile(data: output as Data, mediaType: isPNG ? .png : .jpeg)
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

    private static func encode(_ image: CGImage, as type: UTType, quality: Double = 1) -> Data? {
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil) else {
            return nil
        }
        let options: [CFString: Any] = type == .jpeg ? [kCGImageDestinationLossyCompressionQuality: quality] : [:]
        CGImageDestinationAddImage(destination, image, options as CFDictionary)
        return CGImageDestinationFinalize(destination) ? output as Data : nil
    }

    /// A thumbnail of bytes already on the server, which are sent again unchanged.
    @concurrent
    static func thumbnail(of data: Data) async -> CGImage? {
        CGImageSourceCreateWithData(data as CFData, nil).flatMap { downscaled($0, edge: thumbnailEdge) }
    }

    /// The pixel size of encoded image bytes, for checks.
    static func pixelSize(of data: Data) -> CGSize? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
            let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
            let width = properties[kCGImagePropertyPixelWidth] as? Int,
            let height = properties[kCGImagePropertyPixelHeight] as? Int
        else { return nil }
        return CGSize(width: width, height: height)
    }
}
