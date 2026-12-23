#if DEBUG
import SwiftUI

extension GalleryCatalog {
    /// The step detail sheet's entries: a command's states, then one step of each other kind.
    static var toolDetail: [GalleryEntry] {
        [
            entry("default", ToolDetailSamples.command),
            entry("failed", ToolDetailSamples.failedCommand),
            entry("running", ToolDetailSamples.runningCommand),
            entry("images", ToolDetailSamples.images),
            entry("read", ToolDetailSamples.read),
            entry("edit", ToolDetailSamples.edit),
            entry("write", ToolDetailSamples.write),
            entry("grep", ToolDetailSamples.grep),
            entry("web-search", ToolDetailSamples.webSearch),
            entry("web-fetch", ToolDetailSamples.webFetch),
            entry("script", ToolDetailSamples.script),
            entry("git", ToolDetailSamples.git),
            entry("environment", ToolDetailSamples.environment),
            entry("unknown-tool", ToolDetailSamples.unknownTool),
            entry("tool-failed", ToolDetailSamples.failedEdit),
            entry("tool-running", ToolDetailSamples.runningScript),
        ]
    }

    private static func entry(
        _ state: String, _ sample: @autoclosure @escaping () -> ToolDetailSample
    ) -> GalleryEntry {
        GalleryEntry("command-output", state: state) { DetailSheet(sample: sample()) }
    }
}

private struct DetailSheet: View {
    @State private var store: ConversationStore
    @State private var service: SampleService
    private let entry: EntryID

    init(sample: ToolDetailSample) {
        _store = State(initialValue: ConversationStore(snapshot: sample.snapshot))
        _service = State(initialValue: sample.service)
        entry = sample.entry
    }

    var body: some View {
        SheetSample {
            ToolDetailScreen(store: store, entryID: entry, service: service, clock: { Sample.now })
        }
    }
}
#endif
