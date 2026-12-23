import Foundation
import Testing
import UIKit

@testable import CloudSWE

@Suite("ImageDownsampler")
struct ImageDownsamplerTests {
    /// A solid-colour PNG of the given pixel size (scale 1, so points are pixels).
    static func png(width: Int, height: Int) -> Data? {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format)
        return renderer.pngData { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        }
    }

    @Test func downsamplesByShorterSideWithoutEnlargingSmallImages() throws {
        let landscape = try #require(Self.png(width: 2576, height: 1800))
        let landscapeOut = try #require(ImageDownsampler.downsample(landscape, shorterSide: 168))
        let pixels = landscapeOut.size.applying(.init(scaleX: landscapeOut.scale, y: landscapeOut.scale))
        #expect(abs(pixels.height - 168) <= 1)
        #expect(abs(pixels.width - 168.0 * 2576 / 1800) <= 1)

        let tall = try #require(Self.png(width: 900, height: 3000))
        let tallOut = try #require(ImageDownsampler.downsample(tall, shorterSide: 300))
        #expect(abs(tallOut.size.width - 300) <= 1)
        #expect(abs(tallOut.size.height - 1000) <= 1)

        let small = try #require(Self.png(width: 100, height: 60))
        let smallOut = try #require(ImageDownsampler.downsample(small, shorterSide: 168))
        #expect(smallOut.size == CGSize(width: 100, height: 60))
    }

    @Test func bytesThatAreNotAnImageGiveNothing() {
        #expect(ImageDownsampler.downsample(Data("not an image".utf8), shorterSide: 168) == nil)
        #expect(ImageDownsampler.downsample(Data(), shorterSide: 168) == nil)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ToolImageCacheTests {
    /// Each image is 16 MB decoded, so the fourth is over the limit and one of the first is let go.
    @Test func keptImagesAreLimitedToTheirDecodedSize() async throws {
        let png = try #require(ImageDownsamplerTests.png(width: 2_048, height: 2_048))
        let ids = (1...4).map { AttachmentID("image-\($0)") }
        var state = SampleState.chats
        for id in ids {
            state.attachments[.init(id: id, original: false)] = AttachmentBytes(data: png, mediaType: "image/png")
        }
        let service = SampleService(state)
        let cache = ToolImageCache(service: service, session: SampleState.retryChat.id)
        func read(_ ids: ArraySlice<AttachmentID>) async throws {
            for id in ids { _ = try await cache.image(ImageRef(attachmentId: id, mediaType: Open(.png)), shorterSide: 2_048) }
        }
        try await read(ids.prefix(2))
        try await read(ids.prefix(2))
        #expect(service.calls(to: .attachment).count == 2, "both fit")
        try await read(ids[...])
        try await read(ids[...])
        #expect(service.calls(to: .attachment).count > 4, "the four don't")
    }
}
