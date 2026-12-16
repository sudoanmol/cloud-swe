import SwiftUI

/// One file's text with line numbers and highlighting, in `@pierre/diffs`' own look under its file header. A highlighted
/// range is marked and scrolled to the middle of the view. `wrap` folds long lines instead of scrolling them sideways.
///
/// `payload` is the file as `CodeViewerPayload.file` encodes it, once per read; nil until it is ready, while the page
/// loads the grammar of `language`.
struct CodeFileView: View {
    let payload: String?
    var language: String?
    var wrap = false
    /// Called once the first content is on screen.
    var onReady: () -> Void = {}

    var body: some View {
        CodeViewerHost(content: payload.map(CodeViewerContent.file), language: language, wrap: wrap) { event in
            if case .rendered = event { onReady() }
        }
    }
}
