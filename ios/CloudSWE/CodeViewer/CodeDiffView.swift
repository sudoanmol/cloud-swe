import SwiftUI

/// A scrolling list of changed files in `@pierre/diffs`' own look: each file is the library's header and its diff.
/// One web view holds the whole list. The navigation bar, scope chips and the "3 files +86 −12 / Collapse all" row stay with the
/// screen that hosts this.
///
/// `payload` is the list as `CodeViewerPayload.diff` encodes it, once per answer; nil until it is ready, while the
/// page loads. `collapsed` holds the paths of the folded files: set it to every path to collapse all, empty it to
/// expand all. Tapping the chevron before a file's name adds or removes its path. A binary file, a file with nothing
/// to show and a file whose diff the server left out have no code to fold.
struct CodeDiffView: View {
    let payload: String?
    @Binding var collapsed: Set<String>
    /// Called once the first content is on screen.
    var onReady: () -> Void = {}

    var body: some View {
        CodeViewerHost(content: payload.map { .diff(payload: $0, collapsed: collapsed) }) { event in
            switch event {
            case .rendered: onReady()
            case let .toggle(path):
                if collapsed.contains(path) { collapsed.remove(path) } else { collapsed.insert(path) }
            case .loaded, .mark, .error: break
            }
        }
    }
}
