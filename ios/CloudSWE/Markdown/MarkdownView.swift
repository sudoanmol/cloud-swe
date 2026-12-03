import SwiftUI
import Textual

/// The one place a chat reply's markdown is drawn, so the renderer can be
/// swapped without touching a screen. Styling comes from the design system.
struct MarkdownView: View {
    let markdown: String

    var body: some View {
        StructuredText(markdown: markdown)
            .textual.textSelection(.enabled)
    }
}
