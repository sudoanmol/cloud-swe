import SwiftUI

/// One file's text with line numbers and highlighting, in `@pierre/diffs`' own look under its file header. A highlighted range is marked and
/// scrolled to the middle of the view. `wrap` folds long lines instead of scrolling them sideways.
struct CodeFileView: View {
    let path: String
    let text: String
    var highlightedLines: ClosedRange<Int>?
    var wrap = false
    /// Called once the first content is on screen.
    var onReady: () -> Void = {}

    var body: some View {
        CodeViewerHost(content: content, wrap: wrap) { event in
            if event == .rendered { onReady() }
        }
    }

    private var content: CodeViewerContent? {
        (try? CodeViewerPayload.file(path: path, text: text, highlight: highlightedLines)).map(CodeViewerContent.file)
    }
}
