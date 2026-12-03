import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state on the board.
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
            GalleryEntry("composer", state: "idle", artboard: "13 Chat done") {
                ComposerGalleryScreen(session: SampleState.darkModeChat)
            },
            GalleryEntry("composer", state: "running", artboard: "09 Chat running") {
                ComposerGalleryScreen(session: SampleState.retryChat)
            },
            GalleryEntry("composer", state: "typing-while-running", artboard: "09 Chat running") {
                ComposerGalleryScreen(session: SampleState.retryChat) { rig in
                    rig.model.text = "Also retry on 502 and 503."
                }
            },
            GalleryEntry("composer", state: "waiting-message", artboard: "09b Retry, steer, images") {
                ComposerGalleryScreen(session: retrying)
            },
            GalleryEntry("composer", state: "images", artboard: "09b Retry, steer, images") {
                ComposerGalleryScreen(session: retrying) { rig in
                    rig.typeDraftWithImages()
                }
            },
            GalleryEntry("composer", state: "taken-back", artboard: "09d Message taken back") {
                ComposerGalleryScreen(session: retrying) { rig in
                    rig.typeDraftWithImages()
                    if let waiting = rig.context.waiting.first { rig.model.takeBack(waiting, in: rig.context) }
                }
            },
            GalleryEntry("composer", state: "listening", artboard: "09e Voice listening") {
                ComposerGalleryScreen(session: SampleState.retryChat, transcriber: listeningScript) { rig in
                    rig.model.startListening()
                    rig.clock.date = Sample.now.addingTimeInterval(7)
                }
            },
            GalleryEntry("composer", state: "editing", artboard: "13c Edit message") {
                ComposerGalleryScreen(session: SampleState.darkModeChat) { rig in
                    rig.model.text = "Also add a toggle on the settings page."
                    rig.model.beginEditing(
                        entry: "1",
                        text: "Add a dark mode to the scoreboard that follows the system setting, with a manual override.",
                        laterMessages: 3, in: rig.session.id)
                }
            },
            GalleryEntry("composer", state: "failed", artboard: "Not drawn: a message the server refused") {
                ComposerGalleryScreen(session: SampleState.darkModeChat) { rig in
                    rig.service.onNext(.submitMessage, .fail(.refusal(.modelUnavailable)))
                    rig.model.text = "Add a test for the manual override."
                    rig.model.send(in: rig.context)
                }
            },
        ]
    }

    /// 09b: the server is retrying the model, and "Cap the wait at 60 seconds." waits for the next step.
    static var retrying: Session {
        SampleState.retryChat.changing {
            $0.run = .retrying(
                .init(
                    runId: "run-retry", code: Open(.overloaded), message: "The model is busy.",
                    nextAttemptAt: Sample.now.addingTimeInterval(12)))
            $0.pending = [Sample.pendingInput("Cap the wait at 60 seconds.")]
        }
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

    /// 09b's draft: "Here is the 429 body" and two images.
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
