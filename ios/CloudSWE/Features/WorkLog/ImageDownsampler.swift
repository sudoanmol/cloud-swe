import ImageIO
import UIKit

/// Decodes an image straight to the size it will be drawn at. A model copy can be 2,576 px (about 26 MB decoded), and
/// a 56 pt thumbnail needs a few hundred pixels of it: ImageIO reads only that much and never builds the full bitmap.
nonisolated enum ImageDownsampler {
    /// The image, scaled down so its shorter side is about `shorterSide` pixels, keeping its shape and orientation. The
    /// shorter side, because a thumbnail fills a square and a detail view fills its width: a tall screenshot limited by
    /// its longer side would come out too narrow and be stretched blurry. An image already that small comes back at its
    /// own size, never enlarged. Nil when the bytes aren't an image. Runs on the calling thread: call it off the main
    /// actor.
    static func downsample(_ data: Data, shorterSide: Int) -> UIImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions) else { return nil }
        var options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        let (width, height) = pixelSize(of: source)
        let shorter = min(width, height)
        if shorter > shorterSide {
            // ImageIO limits the longer side, so ask for the longer side that gives this shorter one.
            let longer = Double(max(width, height)) * Double(shorterSide) / Double(shorter)
            options[kCGImageSourceThumbnailMaxPixelSize] = Int(longer.rounded(.up))
        }
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }

    /// The image's width and height in pixels, read from its header without decoding it. Zeros when unreadable.
    private static func pixelSize(of source: CGImageSource) -> (Int, Int) {
        guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else {
            return (0, 0)
        }
        return (properties[kCGImagePropertyPixelWidth] as? Int ?? 0, properties[kCGImagePropertyPixelHeight] as? Int ?? 0)
    }
}
