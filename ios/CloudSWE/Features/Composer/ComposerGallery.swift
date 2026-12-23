#if DEBUG
import SwiftUI

extension GalleryCatalog {
    static var composer: [GalleryEntry] {
        [
            GalleryEntry("composer", state: "typing-while-running") {
                GalleryChat { $0.chat.composer.text = "Also retry on 502 and 503." }
            },
            GalleryEntry("composer", state: "queued") {
                GalleryChat(queued)
            },
            GalleryEntry("composer", state: "images") {
                GalleryChat(queued, prepare: typeDraftWithImages)
            },
            GalleryEntry("composer", state: "taken-back") {
                GalleryChat(queued) { rig in
                    typeDraftWithImages(rig)
                    rig.chat.composer.takeBack(queued.pending[0], in: ComposerContext(session: queued))
                }
            },
            GalleryEntry("composer", state: "listening-live") {
                GalleryChat(play: { rig in
                    rig.chat.composer.makeTranscriber = { speakingScript }
                    rig.chat.composer.startListening()
                })
            },
            GalleryEntry("composer", state: "failed") {
                GalleryChat(SampleState.darkModeChat) { rig in
                    rig.service.onNext(.submitMessage, .fail(.refusal(.modelUnavailable)))
                    rig.chat.composer.text = "Add a test for the manual override."
                    rig.chat.composer.send(in: ComposerContext(session: SampleState.darkModeChat))
                }
            },
        ]
    }

    /// The retry chat with a message waiting for the end of the turn.
    private static let queued = SampleState.retryChat.changing {
        $0.pending = [Sample.pendingInput("Cap the wait at 60 seconds.", mode: .followUp)]
    }

    /// "Here is the 429 body" and two images.
    private static func typeDraftWithImages(_ rig: GalleryRig) {
        rig.chat.composer.text = "Here is the 429 body"
        rig.chat.composer.addImages([
            image(DSColor.surfaceMuted, DSColor.controlTrack), image(DSColor.controlTrack, DSColor.grabber),
        ])
    }

    private static func image(_ top: Color, _ bottom: Color) -> ComposerImageSource {
        let renderer = ImageRenderer(
            content: LinearGradient(colors: [top, bottom], startPoint: .topLeading, endPoint: .bottomTrailing)
                .frame(width: 320, height: 320)
                .environment(\.colorScheme, LaunchOptions.current.theme ?? .light))
        let data = renderer.uiImage?.pngData() ?? Data()
        return { data }
    }

    /// A voice as the microphone hears it: a sentence spoken by the Mac's own voice, about 28 dB under full scale in
    /// a room at -60 dB, as its loudness in dB for each slot. The real meter turns it into levels.
    private static var speakingScript: ScriptedTranscriber {
        let heard: [Float] = [
            -60, -60, -60, -60, -60, -60, -60, -60, -30, -26, -26, -31, -36, -26, -28, -27, -25, -29, -40, -27, -27,
            -27, -27, -27, -26, -36, -41, -26, -27, -28, -32, -27, -27, -38, -37, -26, -25, -26, -26, -28, -47, -29,
            -27, -27, -33, -28, -27, -30, -46, -29, -27, -27, -29, -33, -46, -60, -60, -60, -32, -26, -29, -43, -27,
            -27, -33, -58, -28, -29, -27, -27, -27, -29, -31, -36, -33, -27, -42, -33, -44, -26, -26, -33, -31, -26,
            -31, -42, -28, -30, -32, -40, -44, -60, -60, -60, -51, -36, -29, -26, -26, -27, -29, -33, -37, -26, -27,
            -30, -49, -29, -27, -29, -42, -35, -25, -24, -25, -27, -32, -27, -29, -30, -26, -27, -26, -28, -44, -30,
            -29, -32, -26, -27, -28, -27, -27, -28, -30, -30, -37, -59, -60, -60, -60, -29, -27, -26, -27, -27, -29,
            -29, -43, -31, -27, -29, -37, -50, -30, -27, -27, -28, -34, -57, -60, -60, -60, -60, -60, -60, -60, -60,
        ]
        var meter = VoiceMeter()
        return ScriptedTranscriber(
            [.words(settled: "Also retry on 502", volatile: " and 503…")]
                + heard.map { .level(meter.level(decibels: $0)) },
            final: "Also retry on 502 and 503.", pace: .seconds(VoiceMeter.slot))
    }
}
#endif
