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

/// Keeps a reply's line breaks. Markdown joins two lines of one paragraph with a space, so an answer the agent wrote
/// one item per line, without bullets, read as a single line. Each such break becomes a hard break: two spaces before
/// the newline. A break at the end of a block, such as before a list item or after a heading, is ignored by the
/// parser, and fenced code keeps its text as it is.
nonisolated enum LineBreaks {
    static func kept(_ markdown: String) -> String {
        var lines = markdown.replacing("\r\n", with: "\n").replacing("\r", with: "\n").components(separatedBy: "\n")
        var fence = CodeFence()
        for index in lines.indices.dropLast() {
            if fence.takes(lines[index]) { continue }
            let line = lines[index].trimmingCharacters(in: .whitespaces)
            let next = lines[index + 1].trimmingCharacters(in: .whitespaces)
            if !line.isEmpty, !next.isEmpty, !lines[index].hasSuffix("  ") { lines[index] += "  " }
        }
        return lines.joined(separator: "\n")
    }
}

/// Tidies the end of a reply that is still being written, so half-typed markdown doesn't flash as raw symbols:
/// a table appears once its header is complete, a link shows its text until its address is, and an open bold or
/// code run is closed. Only the last block is touched, and nothing inside an open code block.
nonisolated enum LiveMarkdown {
    static func settled(_ markdown: String) -> String {
        var lines = markdown.components(separatedBy: "\n")
        // Fences as `LineBreaks` reads them. Counting fence lines got two cases wrong: a `~~~` line inside a backtick
        // block, and a short run of marks inside a longer fence, each made an open block look closed or a closed one
        // look open, so the text flickered as it grew.
        var fence = CodeFence()
        for line in lines { _ = fence.takes(line) }
        guard fence.open == nil else { return markdown }

        // The last block: the lines after the last blank one.
        let start = (lines.lastIndex { $0.trimmingCharacters(in: .whitespaces).isEmpty }).map { $0 + 1 } ?? 0
        if lines[start...].first?.trimmingCharacters(in: .whitespaces).hasPrefix("|") == true {
            // A table needs its header and a finished divider row. A row is finished once a line follows it.
            if lines.count - start < 3 { lines.removeSubrange(start...) }
            return lines.joined(separator: "\n")
        }

        guard var last = lines.popLast() else { return markdown }
        last = last.replacing(/\[([^\]]*)\]\([^)]*$/) { String($0.output.1) }
        if count("`", in: last) % 2 == 1 { last += "`" }
        if count("**", in: last) % 2 == 1 { last += "**" }
        return (lines + [last]).joined(separator: "\n")
    }

    private static func count(_ mark: String, in line: String) -> Int {
        line.components(separatedBy: mark).count - 1
    }
}

/// Follows fenced code blocks down a markdown text, one line at a time. A block opens on a line that starts with
/// three or more backticks or tildes, and closes on a line of at least as many of the same mark and nothing else. So
/// a `~~~` line inside a backtick block, and a shorter run of the block's own mark, are both code.
nonisolated struct CodeFence {
    /// The marks that opened the block the last line taken was in, or nil outside one.
    private(set) var open: String?

    /// Takes the next line. True when it is a fence, or a line of code inside one.
    mutating func takes(_ line: String) -> Bool {
        let line = line.trimmingCharacters(in: .whitespaces)
        if let open {
            if line.hasPrefix(open), line.allSatisfy({ $0 == open.first }) { self.open = nil }
            return true
        }
        guard let mark = line.first, mark == "`" || mark == "~", line.hasPrefix(String(repeating: mark, count: 3))
        else { return false }
        open = String(line.prefix { $0 == mark })
        return true
    }
}
