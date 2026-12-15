import Foundation

/// The one line a collapsed thought shows, as T3 Code picks it (`liveThoughtLine`): a leading `**Heading**` when the
/// thought opens with one, else its first sentence, with the markdown taken out so it reads as plain words.
nonisolated enum ThoughtLine {
    static func of(_ markdown: String) -> String {
        let heading = firstMatch(Self.heading, in: markdown, group: 1)
        var text = heading ?? markdown
        for (pattern, template) in replacements { text = replace(pattern, in: text, with: template) }
        text = text.trimmingCharacters(in: .whitespaces)
        if heading != nil { return text }
        guard let end = firstMatch(sentenceEnd, in: text, group: 0, keepsEnd: true) else { return text }
        return end
    }

    // Compiled once: a thought's row asks for its line on every build.
    private static let heading = regex(#"^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)"#)
    private static let replacements: [(NSRegularExpression, String)] = [
        // Links and images keep their words; headings, list markers and quotes lose their marks.
        (regex(#"!?\[([^\]]*)\]\([^)]*\)"#), "$1"),
        (regex(#"(?m)^[ \t]*(?:#{1,6}|[-*+>]|\d+\.)[ \t]+"#), ""),
        // Bold and italic pairs keep their words; a lone `**`, as in a glob (`src/**`), stays.
        (regex(#"\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*"#), "$1"),
        (regex(#"(^|[^\w*])\*(?!\s)([^*\n]+)(?<!\s)\*(?![\w*])"#), "$1$2"),
        (regex(#"(^|\W)_(?![\s_])([^_\n]+)(?<![\s_])_(?!\w)"#), "$1$2"),
        (regex(#"`+|~~"#), ""),
        (regex(#"\s+"#), " "),
    ]
    /// A sentence ends at a stop followed by a space; CJK sentences end in full-width marks with no space after.
    private static let sentenceEnd = regex(#"[.?!]["'”’)]?(?=\s)|[。！？]["'”’）」』]?"#)

    private static func regex(_ pattern: String) -> NSRegularExpression {
        // The patterns are constants, so one that doesn't compile is a mistake in this file.
        try! NSRegularExpression(pattern: pattern)
    }

    /// The first match's `group`, or with `keepsEnd` the text up to the end of the match.
    private static func firstMatch(
        _ regex: NSRegularExpression, in text: String, group: Int, keepsEnd: Bool = false
    ) -> String? {
        guard let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
            let range = Range(match.range(at: group), in: text)
        else { return nil }
        return keepsEnd ? String(text[..<range.upperBound]) : String(text[range])
    }

    private static func replace(_ regex: NSRegularExpression, in text: String, with template: String) -> String {
        regex.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: template)
    }
}
