import SwiftUI
import Textual

/// A chat reply's markdown, in the app's type and colours. The only file that imports Textual, so the library can
/// be swapped here. The whole text is parsed again when it changes, which is how a streaming reply updates. A
/// finished reply is parsed once (`ChatMarkdownParser`).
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
        StructuredText(
            LineBreaks.kept(isLive ? LiveMarkdown.settled(markdown) : markdown), parser: ChatMarkdownParser(keeps: !isLive))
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
///
/// A finished text's parse is kept. The chat's rows are lazy, so a reply scrolled away and back is a new view that
/// asked for the same parse again, on the main thread, as did every reply of a chat opened a second time. A reply
/// still streaming is a new text on every word and isn't kept.
private struct ChatMarkdownParser: MarkupParser {
    let keeps: Bool

    private final class Parsed {
        let text: AttributedString
        init(_ text: AttributedString) { self.text = text }
    }

    /// Bounded by the characters parsed, about 4 MB of replies; the system empties it when memory runs short.
    private static let parsed: NSCache<NSString, Parsed> = {
        let cache = NSCache<NSString, Parsed>()
        cache.totalCostLimit = 2_000_000
        return cache
    }()

    func attributedString(for input: String) throws -> AttributedString {
        if keeps, let kept = Self.parsed.object(forKey: input as NSString) { return kept.text }
        var text = try AttributedStringMarkdownParser.markdown().attributedString(for: input)
        for run in text.runs where run.link != nil && run.link?.scheme == nil {
            text[run.range].inlinePresentationIntent = (run.inlinePresentationIntent ?? []).union(.code)
        }
        if keeps { Self.parsed.setObject(Parsed(text), forKey: input as NSString, cost: input.utf16.count) }
        return text
    }
}
