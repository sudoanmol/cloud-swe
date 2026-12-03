import SwiftUI

/// One file's text with line numbers and highlighting, in `@pierre/diffs`' own look under its file header. A highlighted range is marked and
/// scrolled to the middle of the view. `wrap` folds long lines instead of scrolling them sideways.
/// `CodeLanguage.forPath(path)?.name` names the language for a line such as "214 lines · TypeScript".
struct CodeFileView: View {
    let path: String
    let text: String
    var highlightedLines: ClosedRange<Int>?
    var wrap = false
    /// A line under the file, such as "Read only. 214 lines · TypeScript".
    var footer: String?
    /// Called once the first content is on screen.
    var onReady: () -> Void = {}

    var body: some View {
        CodeViewerHost(content: content, wrap: wrap) { event in
            if event == .rendered { onReady() }
        }
    }

    private var content: CodeViewerContent? {
        (try? CodeViewerPayload.file(path: path, text: text, highlight: highlightedLines, footer: footer)).map(CodeViewerContent.file)
    }
}
