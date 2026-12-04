import SwiftUI
import Textual

/// A chat reply's markdown, in the app's type and colours. The only file that imports Textual, so the library can
/// be swapped here. The whole text is parsed again when it changes, which is how a streaming reply updates.
struct MarkdownView: View {
    let markdown: String

    var body: some View {
        StructuredText(markdown: markdown)
            .font(DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .lineSpacing(4)
            .textual.inlineStyle(
                InlineStyle()
                    .code(.font(DSType.monoBody))
                    .strong(.fontWeight(.semibold))
                    .link(.foregroundColor(DSColor.link))
            )
            .textual.textSelection(.enabled)
    }
}
