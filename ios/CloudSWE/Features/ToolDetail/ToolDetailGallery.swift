#if DEBUG
import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state.
    static var toolDetail: [GalleryEntry] {
        ToolDetailGallery.entries
    }
}

private enum ToolDetailGallery {
    static var entries: [GalleryEntry] {
        [
            GalleryEntry("command-output", title: "Command output") {
                CommandSheet(.standard)
            },
            GalleryEntry("command-output", state: "failed", title: "Command output") {
                CommandSheet(.failed)
            },
            GalleryEntry("command-output", state: "running", title: "Command output") {
                CommandSheet(.running)
            },
            GalleryEntry("command-output", state: "images", title: "Command output") {
                CommandSheet(.images)
            },
            GalleryEntry("command-output", state: "read-image", title: "Command output") {
                CommandSheet(.imageRead)
            },
        ]
            + ToolDetailSamples.Kind.allCases.map { kind in
                GalleryEntry("command-output", state: kind.state, title: "Command output") {
                    DetailSheet(ToolDetailSamples.sample(kind))
                }
            }
    }
}

/// A command's sheet, from the command output samples.
private struct CommandSheet: View {
    let kind: ToolCallSamples.CommandKind

    init(_ kind: ToolCallSamples.CommandKind) { self.kind = kind }

    var body: some View { DetailSheet(ToolCallSamples.command(kind)) }
}

/// A step's detail sheet on a service that also holds the sample tool's images.
private struct DetailSheet: View {
    @State private var store: ConversationStore
    @State private var service: SampleService
    private let entry: EntryID

    init(_ sample: ToolCallSamples.CommandSample) {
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
