import ImageIO
import UIKit

/// Decodes an image straight to the size it will be drawn at. A model copy can be 2,576 px (about 26 MB decoded), and
/// a 56 pt thumbnail needs a few hundred pixels of it: ImageIO reads only that much and never builds the full bitmap.
nonisolated enum ImageDownsampler {
    /// The image, scaled down so its longer side is at most `maxPixelSize`, keeping its shape and its orientation. An
    /// image already that small comes back at its own size, never enlarged. Nil when the bytes aren't an image.
    /// Runs on the calling thread: call it off the main actor.
    static func downsample(_ data: Data, maxPixelSize: Int) -> UIImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions) else { return nil }
        var options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        if longerSide(of: source) > maxPixelSize {
            options[kCGImageSourceThumbnailMaxPixelSize] = maxPixelSize
        }
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }

    /// The pixel size of the image's longer side, read from its header without decoding it. Zero when unreadable.
    private static func longerSide(of source: CGImageSource) -> Int {
        guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return 0 }
        let width = properties[kCGImagePropertyPixelWidth] as? Int ?? 0
        let height = properties[kCGImagePropertyPixelHeight] as? Int ?? 0
        return max(width, height)
    }
}
