#if DEBUG
import SwiftUI
import UIKit

/// The starting chat's gallery entries: `-screen starting-chat -state default|images|no-answer|titled`.
enum StartingChatGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("starting-chat", title: "A chat starting") {
                StartingChatScreen(starting: starting(), live: nil, isWaitingForAnswer: false, back: {})
            },
            GalleryEntry("starting-chat", state: "images", title: "A chat starting, with images") {
                StartingChatScreen(starting: starting(images: 2), live: nil, isWaitingForAnswer: false, back: {})
            },
            GalleryEntry("starting-chat", state: "no-answer", title: "A chat starting, no answer yet") {
                StartingChatScreen(starting: starting(), live: nil, isWaitingForAnswer: true, back: {})
            },
            GalleryEntry("starting-chat", state: "titled", title: "A chat starting, its title known") {
                StartingChatScreen(
                    starting: starting(), live: Sample.session(title: "Retry Git proxy pushes on 429"),
                    isWaitingForAnswer: false, back: {})
            },
        ]
    }

    private static func starting(images count: Int = 0) -> StartingChat {
        let bytes = Sample.avatarBytes()
        let images = (0..<count).map { index in
            OutboxImage(id: AttachmentID("starting-\(index)"), model: OutboxImageFile(data: bytes, mediaType: .png))
        }
        let thumbnail = UIImage(data: bytes)
        return StartingChat(
            id: OperationID("starting-gallery"),
            text: "Pushes fail on GitHub 429s. Add a retry with backoff to the proxy push path and cover it with a test.",
            images: images, thumbnails: Dictionary(uniqueKeysWithValues: images.map { ($0.id, thumbnail) })
                .compactMapValues(\.self),
            folder: "cloud-swe", model: ModelChoice(id: .opus, effort: .medium))
    }
}
#endif
