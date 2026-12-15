import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state.
    static var composer: [GalleryEntry] {
        #if DEBUG
        ComposerGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum ComposerGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("composer", state: "idle", title: "Chat done") {
                ComposerGalleryScreen(session: SampleState.darkModeChat)
            },
            GalleryEntry("composer", state: "running", title: "Chat running") {
                ComposerGalleryScreen(session: SampleState.retryChat)
            },
            GalleryEntry("composer", state: "typing-while-running", title: "Chat running") {
                ComposerGalleryScreen(session: SampleState.retryChat) { rig in
                    rig.model.text = "Also retry on 502 and 503."
                }
            },
            GalleryEntry("composer", state: "waiting-message", title: "Retry, steer, images") {
                ComposerGalleryScreen(session: retrying)
            },
            GalleryEntry("composer", state: "queued", title: "Retry, a queued message waiting") {
                ComposerGalleryScreen(session: retrying(.followUp))
            },
            GalleryEntry("composer", state: "images", title: "Retry, steer, images") {
                ComposerGalleryScreen(session: retrying) { rig in
                    rig.typeDraftWithImages()
                }
            },
            GalleryEntry("composer", state: "taken-back", title: "Message taken back") {
                ComposerGalleryScreen(session: retrying) { rig in
                    rig.typeDraftWithImages()
                    if let waiting = rig.context.waiting.first { rig.model.takeBack(waiting, in: rig.context) }
                }
            },
            GalleryEntry("composer", state: "listening", title: "Voice listening") {
                ComposerGalleryScreen(session: SampleState.retryChat, transcriber: listeningScript) { rig in
                    rig.model.startListening()
                    rig.clock.date = Sample.now.addingTimeInterval(7)
                }
            },
            GalleryEntry("composer", state: "listening-live", title: "Voice listening, wave moving") {
                ComposerGalleryScreen(session: SampleState.retryChat, transcriber: speakingScript) { rig in
                    rig.model.startListening()
                }
            },
            GalleryEntry("composer", state: "editing", title: "Edit message") {
                ComposerGalleryScreen(session: SampleState.darkModeChat) { rig in
                    rig.model.text = "Also add a toggle on the settings page."
                    rig.model.beginEditing(
                        entry: "1",
                        text: "Add a dark mode to the scoreboard that follows the system setting, with a manual override.",
                        laterMessages: 3, in: rig.session.id)
                }
            },
            GalleryEntry("composer", state: "failed", title: "A message the server refused") {
                ComposerGalleryScreen(session: SampleState.darkModeChat) { rig in
                    rig.service.onNext(.submitMessage, .fail(.refusal(.modelUnavailable)))
                    rig.model.text = "Add a test for the manual override."
                    rig.model.send(in: rig.context)
                }
            },
        ]
    }

    /// The server is retrying the model, and "Cap the wait at 60 seconds." waits for the next step.
    static var retrying: Session { retrying(.steer) }

    /// The same, with the waiting message sent in `mode`.
    static func retrying(_ mode: MessageMode) -> Session {
        SampleState.retryChat.changing {
            $0.run = .retrying(
                .init(
                    runId: "run-retry", code: Open(.overloaded), message: "The model is busy.",
                    nextAttemptAt: Sample.now.addingTimeInterval(12)))
            $0.pending = [Sample.pendingInput("Cap the wait at 60 seconds.", mode: mode)]
        }
    }

    /// A voice as the microphone hears it: a sentence spoken by the Mac's own voice, about 28 dB under full scale in
    /// a room at -60 dB, as its loudness in dB for each slot. The real meter turns it into levels.
    static var speakingScript: ScriptedTranscriber {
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
            heard.map { .level(meter.level(decibels: $0, seconds: VoiceMeter.slot)) },
            final: "Also retry on 502 and 503.", pace: .seconds(VoiceMeter.slot))
    }

    static var listeningScript: ScriptedTranscriber {
        let wave: [Double] = [
            0.3, 0.5, 0.8, 0.4, 0.6, 0.9, 0.3, 0.5, 0.95, 0.6, 0.35, 0.3, 0.7, 0.4, 0.85, 1, 0.6, 0.4, 0.75, 0.5, 0.3,
            0.65, 0.9, 0.45, 0.8, 0.5, 0.35,
        ]
        return ScriptedTranscriber(
            wave.map(TranscriptionEvent.level)
                + [.words(settled: "Also retry on 502 and 503, and cap", volatile: " the wait at…")],
            final: "Also retry on 502 and 503, and cap the wait at 60 seconds.")
    }
}

/// A composer on a sample chat: a real `Outbox` and `ConversationStore` over `SampleService`, so its buttons work.
@MainActor
private final class ComposerGalleryRig {
    final class Clock {
        var date = Sample.now
    }

    let session: Session
    let service: SampleService
    let store: ConversationStore
    let model: ComposerModel
    let clock = Clock()

    init(session: Session, transcriber: (any Transcribing)?) {
        self.session = session
        let service = SampleService(.chats)
        service.update { $0.store(session) }
        self.service = service
        let conversation = ConversationRef(session: session.id, conversation: session.activeConversationId)
        store = ConversationStore(feed: service, conversation: conversation)
        let directory = FileManager.default.temporaryDirectory.appending(path: "composer-gallery-\(UUID().uuidString)")
        let outbox = Outbox(service: service, directory: directory)
        let clock = clock
        model = ComposerModel(
            key: .session(session.id), drafts: ComposerDrafts(), target: .chat(outbox: outbox, service: service),
            now: { clock.date }, makeTranscriber: { transcriber ?? OnDeviceTranscriber() })
    }

    var context: ComposerContext {
        ComposerContext(session: store.session ?? session)
    }

    /// A draft: "Here is the 429 body" and two images.
    func typeDraftWithImages() {
        model.text = "Here is the 429 body"
        model.addImages([Self.image(DSColor.surfaceMuted, DSColor.controlTrack), Self.image(DSColor.controlTrack, DSColor.grabber)])
    }

    private static func image(_ top: Color, _ bottom: Color) -> ComposerImageSource {
        let renderer = ImageRenderer(
            content: LinearGradient(colors: [top, bottom], startPoint: .topLeading, endPoint: .bottomTrailing)
                .frame(width: 320, height: 320)
                .environment(\.colorScheme, LaunchOptions.current.theme ?? .light))
        let data = renderer.uiImage?.pngData() ?? Data()
        return { data }
    }
}

private struct ComposerGalleryScreen: View {
    @State private var rig: ComposerGalleryRig
    private let prepare: (ComposerGalleryRig) -> Void

    init(
        session: Session, transcriber: (any Transcribing)? = nil, prepare: @escaping (ComposerGalleryRig) -> Void = { _ in }
    ) {
        _rig = State(initialValue: ComposerGalleryRig(session: session, transcriber: transcriber))
        self.prepare = prepare
    }

    var body: some View {
        let session = rig.store.session ?? rig.session
        DSColor.background
            .ignoresSafeArea()
            .overlay(alignment: .bottom) {
                ComposerView(
                    model: rig.model, context: rig.context,
                    modelName: ModelID(rawValue: session.model.id)?.displayName ?? session.model.id,
                    modelEffort: session.model.effort.known?.displayName)
                    .padding(.horizontal, DSSpacing.dockMargin)
                    .padding(.bottom, DSSpacing.xxl)
                    .ignoresSafeArea(.container, edges: .bottom)
            }
            .task {
                rig.store.start()
                prepare(rig)
            }
    }
}
#endif
