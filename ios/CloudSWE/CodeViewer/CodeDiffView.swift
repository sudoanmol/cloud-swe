import SwiftUI

/// A scrolling list of changed files in `@pierre/diffs`' own look: each file is the library's header and its diff.
/// One web view holds the whole list. The navigation bar, scope chips and the "3 files +86 −12 / Collapse all" row stay with the
/// screen that hosts this.
///
/// `collapsed` holds the paths of the folded files: set it to every path to collapse all, empty it to expand all.
/// Tapping the chevron before a file's name adds or removes its path. A binary file, a file with nothing to show and a file whose
/// diff the server left out have no code to fold.
struct CodeDiffView: View {
    let files: [CodeDiffFile]
    @Binding var collapsed: Set<String>
    /// A line under the last file, such as "Showing the first 1,000 changed files."
    var footer: String?
    var strings: CodeViewerPayload.Strings = .standard
    /// Called once the first content is on screen.
    var onReady: () -> Void = {}

    var body: some View {
        CodeViewerHost(content: content) { event in
            switch event {
            case .rendered: onReady()
            case let .toggle(path):
                if collapsed.contains(path) { collapsed.remove(path) } else { collapsed.insert(path) }
            case .loaded, .error: break
            }
        }
    }

    private var content: CodeViewerContent? {
        guard let payload = try? CodeViewerPayload.diff(files, footer: footer, strings: strings),
            let collapsed = try? CodeViewerPayload.collapsed(collapsed)
        else { return nil }
        return .diff(payload: payload, collapsed: collapsed)
    }
}
