import Foundation

/// Tidies the end of a reply that is still being written, so half-typed markdown doesn't flash as raw symbols:
/// a table appears once its header is complete, a link shows its text until its address is, and an open bold or
/// code run is closed. Only the last block is touched, and nothing inside an open code block.
nonisolated enum LiveMarkdown {
    static func settled(_ markdown: String) -> String {
        var lines = markdown.components(separatedBy: "\n")
        // Both kinds of fence, as `LineBreaks` reads them: inside an open `~~~` block a closing mark was added to
        // the last line of code.
        for fence in ["```", "~~~"] {
            let marks = lines.count { $0.trimmingCharacters(in: .whitespaces).hasPrefix(fence) }
            guard marks.isMultiple(of: 2) else { return markdown }
        }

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
