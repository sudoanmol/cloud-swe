import SwiftUI
import Textual

/// A chat reply's markdown, in the app's type and colours. The only file that imports Textual, so the library can
/// be swapped here. The whole text is parsed again when it changes, which is how a streaming reply updates.
struct MarkdownView: View {
    /// A reply is the chat's prose. A thought is set one size down and muted, so it never reads as the answer.
    enum Style {
        case reply, thought
    }

    let markdown: String
    /// The reply is still being written, so its end may be half a table, link or bold run.
    var isLive = false
    var style = Style.reply

    var body: some View {
        StructuredText(LineBreaks.kept(isLive ? LiveMarkdown.settled(markdown) : markdown), parser: ChatMarkdownParser())
            .font(style == .reply ? DSType.body : DSType.detail)
            .foregroundStyle(style == .reply ? DSColor.textPrimary : DSColor.textSecondary)
            .lineSpacing(style == .reply ? 4 : 2)
            .textual.inlineStyle(
                InlineStyle()
                    .code(.font(style == .reply ? DSType.code : DSType.codeSmall))
                    .strong(.fontWeight(.semibold))
                    .link(.foregroundColor(DSColor.link))
            )
            .textual.codeBlockStyle(ChatCodeBlockStyle())
            .textual.textSelection(.enabled)
    }
}

/// Textual's default code block, set in OpenMono. The default asks for `.monospaced()`, which turns Allo into the
/// system's monospaced font, since Allo has no monospaced face.
private struct ChatCodeBlockStyle: StructuredText.CodeBlockStyle {
    func makeBody(configuration: Configuration) -> some View {
        StructuredText.DefaultCodeBlockStyle().makeBody(configuration: configuration)
            .font(DSType.code)
    }
}

/// Textual's markdown parser, plus one rule: a link to a file (one with no scheme, such as `src/theme.ts:42`) is
/// set as code. Foundation's parser drops the code mark from text inside a link, so backticks there do nothing.
private struct ChatMarkdownParser: MarkupParser {
    func attributedString(for input: String) throws -> AttributedString {
        var text = try AttributedStringMarkdownParser.markdown().attributedString(for: input)
        for run in text.runs where run.link != nil && run.link?.scheme == nil {
            text[run.range].inlinePresentationIntent = (run.inlinePresentationIntent ?? []).union(.code)
        }
        return text
    }
}
