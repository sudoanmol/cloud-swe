import SwiftUI
import UIKit

/// Wraps monospaced text at spaces only, with a hanging indent. A word is never broken.
nonisolated enum DSCodeWrapper {
    struct VisualLine: Equatable, Sendable {
        /// The rest of a line that was wrapped.
        let isContinuation: Bool
        /// The text with its indent.
        let text: String
        let columnCount: Int
    }

    /// A word wider than `maxColumns` stays whole on a line of its own. The indent takes at most a third of the width.
    static func wrapLine(_ line: String, maxColumns: Int) -> [VisualLine] {
        let limit = max(12, maxColumns)
        let leading = line.prefix { $0 == " " }
        let hangingCount = min(leading.count + 2, max(2, limit / 3))

        var result: [VisualLine] = []
        var current = String(leading)
        var spaces = 0
        var hasWord = false
        for part in line.dropFirst(leading.count).split(separator: " ", omittingEmptySubsequences: false) {
            // Each space in a row leaves an empty part, so the gap before a word keeps its width.
            spaces += 1
            guard !part.isEmpty else { continue }
            let gap = hasWord ? spaces : 0
            if hasWord, current.count + gap + part.count > limit {
                result.append(VisualLine(isContinuation: !result.isEmpty, text: current, columnCount: current.count))
                current = String(repeating: " ", count: hangingCount) + part
            } else {
                current += String(repeating: " ", count: gap) + part
            }
            hasWord = true
            spaces = 0
        }
        result.append(VisualLine(isContinuation: !result.isEmpty, text: current, columnCount: current.count))
        return result
    }
}

/// Code or a command's output, wrapped by `DSCodeWrapper`. A block with a word too long for its width scrolls sideways.
struct DSCodeBlock: View {
    @State private var width: CGFloat = 320
    @ScaledMetric(relativeTo: .footnote) private var fontSize: CGFloat = 13

    let lines: [String]
    let showsCard: Bool

    init(_ code: String, showsCard: Bool = true) {
        // By `isNewline`: to `split`, a "\r\n" is one character that isn't a "\n".
        lines = Self.textMarks(code)
            .split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
        self.showsCard = showsCard
    }

    /// The info mark tools print (`ℹ tests 6`) is drawn as a blue emoji square unless it is marked as text.
    nonisolated static func textMarks(_ text: String) -> String {
        text.replacingOccurrences(
            of: "\u{2139}[\u{FE0E}\u{FE0F}]?", with: "\u{2139}\u{FE0E}", options: .regularExpression)
    }

    var body: some View {
        let advance = fontSize * Self.advancePerPoint
        let columns = max(14, Int(max(120, width - (showsCard ? DSSpacing.lg * 2 : 0)) / advance))
        let rows = lines.flatMap { DSCodeWrapper.wrapLine($0, maxColumns: columns) }
        let widest = rows.map(\.columnCount).max() ?? 0
        Group {
            if widest > columns {
                ScrollView(.horizontal) {
                    text(rows, width: max(width, CGFloat(widest) * advance + inset * 2), overflows: true)
                }
            } else {
                text(rows, width: width, overflows: false)
            }
        }
        .padding(.vertical, inset)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(showsCard ? DSColor.surface : .clear)
        .clipShape(.rect(cornerRadius: showsCard ? DSRadius.block : 0, style: .continuous))
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { if $0 > 0 { width = $0 } }
    }

    private var inset: CGFloat { showsCard ? DSSpacing.md : 0 }

    private func text(_ rows: [DSCodeWrapper.VisualLine], width: CGFloat, overflows: Bool) -> some View {
        // Lazy, so a 2,000-line output lays out only the rows on screen when its scroll view scrolls up and down.
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                Text(row.text.isEmpty ? " " : row.text)
                    .font(DSType.codeSmall)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(1)
                    .fixedSize(horizontal: overflows, vertical: false)
                    .padding(.horizontal, inset)
                    .padding(.vertical, DSSpacing.lineGap)
                    .frame(minWidth: width, alignment: .leading)
            }
        }
        .textSelection(.enabled)
    }

    /// How wide a character of `DSType.codeSmall` is, for each point of its size.
    private static let advancePerPoint: CGFloat = {
        let font = DSType.uiFont(.monoRegular, size: 13)
        return ("M" as NSString).size(withAttributes: [.font: font]).width / 13
    }()
}
