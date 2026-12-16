import Foundation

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
