import Foundation

/// The one line a collapsed thought shows, as T3 Code picks it (`liveThoughtLine`): a leading `**Heading**` when the
/// thought opens with one, else its first sentence, with the markdown taken out so it reads as plain words.
nonisolated enum ThoughtLine {
    static func of(_ markdown: String) -> String {
        let heading = firstMatch(#"^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)"#, in: markdown, group: 1)
        var text = heading ?? markdown
        // Links and images keep their words; headings, list markers and quotes lose their marks.
        text = replace(#"!?\[([^\]]*)\]\([^)]*\)"#, in: text, with: "$1")
        text = replace(#"(?m)^[ \t]*(?:#{1,6}|[-*+>]|\d+\.)[ \t]+"#, in: text, with: "")
        // Bold and italic pairs keep their words; a lone `**`, as in a glob (`src/**`), stays.
        text = replace(#"\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*"#, in: text, with: "$1")
        text = replace(#"(^|[^\w*])\*(?!\s)([^*\n]+)(?<!\s)\*(?![\w*])"#, in: text, with: "$1$2")
        text = replace(#"(^|\W)_(?![\s_])([^_\n]+)(?<![\s_])_(?!\w)"#, in: text, with: "$1$2")
        text = replace(#"`+|~~"#, in: text, with: "")
        text = replace(#"\s+"#, in: text, with: " ").trimmingCharacters(in: .whitespaces)
        if heading != nil { return text }
        // A sentence ends at a stop followed by a space; CJK sentences end in full-width marks with no space after.
        guard let end = text.range(of: #"[.?!]["'”’)]?(?=\s)|[。！？]["'”’）」』]?"#, options: .regularExpression) else {
            return text
        }
        return String(text[..<end.upperBound])
    }

    private static func firstMatch(_ pattern: String, in text: String, group: Int) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
            let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
            let range = Range(match.range(at: group), in: text)
        else { return nil }
        return String(text[range])
    }

    private static func replace(_ pattern: String, in text: String, with template: String) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return text }
        return regex.stringByReplacingMatches(
            in: text, range: NSRange(text.startIndex..., in: text), withTemplate: template)
    }
}
