import Foundation

/// Keeps a reply's line breaks. Markdown joins two lines of one paragraph with a space, so an answer the agent wrote
/// one item per line, without bullets, read as a single line. Each such break becomes a hard break: two spaces before
/// the newline. A break at the end of a block, such as before a list item or after a heading, is ignored by the
/// parser, and fenced code keeps its text as it is.
nonisolated enum LineBreaks {
    static func kept(_ markdown: String) -> String {
        var lines = markdown.replacing("\r\n", with: "\n").replacing("\r", with: "\n").components(separatedBy: "\n")
        var fence: String?
        for index in lines.indices.dropLast() {
            let line = lines[index].trimmingCharacters(in: .whitespaces)
            if let open = fence {
                // A fence closes on a line of at least as many of its marks, and nothing else.
                if line.hasPrefix(open), line.allSatisfy({ $0 == open.first }) { fence = nil }
                continue
            }
            if let mark = line.first, mark == "`" || mark == "~", line.hasPrefix(String(repeating: mark, count: 3)) {
                fence = String(line.prefix { $0 == mark })
                continue
            }
            let next = lines[index + 1].trimmingCharacters(in: .whitespaces)
            if !line.isEmpty, !next.isEmpty, !lines[index].hasSuffix("  ") { lines[index] += "  " }
        }
        return lines.joined(separator: "\n")
    }
}
