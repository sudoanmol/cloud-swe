import Foundation
import Synchronization

/// A chat's `preview` and a search snippet are the start of a message as the model wrote it, markdown and all. A row
/// shows them as plain words: code ticks, emphasis, link syntax, heading and list marks go, and the text they held stays.
nonisolated enum PreviewText {
    /// The plain words of the previews seen lately, so a row that redraws doesn't parse its markdown again. A list
    /// redraws its rows on every change, and a preview changes only with a new message.
    private static let made = Mutex<[String: String]>([:])
    /// More than a long list's previews and its search snippets; past it the memory starts over.
    private static let madeLimit = 2_000

    /// `text` without its markdown, on one line. Text that isn't valid markdown is kept as it is, minus stray marks.
    static func plain(_ text: String) -> String {
        if let known = made.withLock({ $0[text] }) { return known }
        let result = parse(text)
        made.withLock { made in
            if made.count >= madeLimit { made.removeAll(keepingCapacity: true) }
            made[text] = result
        }
        return result
    }

    /// Counts the previews parsed inside `withValue`, so a test can check that a row drawn again parses nothing.
    @TaskLocal static var parses: ParseCount?

    final class ParseCount: Sendable {
        private let count = Mutex(0)

        var value: Int { count.withLock { $0 } }

        func add() { count.withLock { $0 += 1 } }
    }

    private static func parse(_ text: String) -> String {
        parses?.add()
        let lines = text.split(whereSeparator: \.isNewline).map { stripBlockMarks(String($0)) }
        let joined = lines.joined(separator: " ")
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible)
        let parsed = (try? AttributedString(markdown: joined, options: options)).map { String($0.characters) } ?? joined
        return collapse(removeStrayMarks(parsed))
    }

    /// Heading marks, quote marks and list bullets at the start of a line.
    private static func stripBlockMarks(_ line: String) -> String {
        line.replacing(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d{1,9}[.)]\s+)/, with: "")
    }

    /// A mark left over because a cut stretch of text opened a span it never closed: `` `cloud-swe-e2e `` or `**Done`.
    private static func removeStrayMarks(_ text: String) -> String {
        text.replacing("`", with: "").replacing("**", with: "").replacing("~~", with: "")
    }

    private static func collapse(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}
