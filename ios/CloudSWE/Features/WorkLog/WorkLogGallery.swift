import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state.
    static var workLog: [GalleryEntry] {
        #if DEBUG
        WorkLogGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum WorkLogGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("work-log", artboard: "17 Work log") {
                WorkLogSheet(
                    store: ConversationStore(snapshot: WorkLogSamples.boardSnapshot),
                    clock: { Sample.now })
            },
            GalleryEntry("work-log", state: "running", artboard: "17 Work log") {
                WorkLogSheet(
                    store: ConversationStore(snapshot: WorkLogSamples.runningSnapshotWithLive),
                    clock: { Sample.now }, liveStarts: WorkLogSamples.runningStarts)
            },
            GalleryEntry("command-output", artboard: "12 Command output") {
                CommandSheet(.standard)
            },
            GalleryEntry("command-output", state: "failed", artboard: "12 Command output") {
                CommandSheet(.failed)
            },
            GalleryEntry("command-output", state: "running", artboard: "12 Command output") {
                CommandSheet(.running)
            },
            GalleryEntry("command-output", state: "images", artboard: "12 Command output") {
                CommandSheet(.images)
            },
        ]
            + ToolDetailSamples.Kind.allCases.map { kind in
                GalleryEntry("command-output", state: kind.state, artboard: "12 Command output") {
                    DetailSheet(ToolDetailSamples.sample(kind))
                }
            }
    }
}

/// A sheet over the plain background, so its detents, corners and glass are the real ones.
private struct WorkLogSheet: View {
    @State private var store: ConversationStore
    private let clock: () -> Date
    private let starts: [ToolCallID: Date]?

    init(store: ConversationStore, clock: @escaping () -> Date, liveStarts: [ToolCallID: Date]? = nil) {
        _store = State(initialValue: store)
        self.clock = clock
        starts = liveStarts
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) {
                WorkLogScreen(store: store, clock: clock, liveStarts: starts)
            }
    }
}

/// A command's sheet, from the command output samples.
private struct CommandSheet: View {
    let kind: WorkLogSamples.CommandKind

    init(_ kind: WorkLogSamples.CommandKind) { self.kind = kind }

    var body: some View { DetailSheet(WorkLogSamples.command(kind)) }
}

/// A step's detail sheet on a service that also holds the sample tool's images.
private struct DetailSheet: View {
    @State private var store: ConversationStore
    @State private var service: SampleService
    private let entry: EntryID

    init(_ sample: WorkLogSamples.CommandSample) {
        let service = SampleService(.chats)
        service.update { state in
            state.sessions[sample.session.id] = sample.session
            for (ref, data) in sample.attachments {
                let key = SampleAttachmentKey(id: ref.attachmentId, original: false)
                state.attachments[key] = AttachmentBytes(data: data, mediaType: ref.mediaType.rawValue)
            }
        }
        _service = State(initialValue: service)
        _store = State(initialValue: ConversationStore(snapshot: sample.snapshot))
        entry = sample.entry
    }

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) {
                ToolDetailScreen(store: store, entryID: entry, service: service, clock: { Sample.now })
            }
    }
}
#endif
