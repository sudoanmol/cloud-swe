import SwiftUI
import UIKit

// MARK: - Inline Code

/// Styled inline OpenMono code span (`git/proxy.ts`, `pnpm test proxy`, `src/theme.ts:42`).
struct DSInlineCode: View {
    nonisolated enum Tone: Sendable {
        case primary
        case link
        case secondary

        var color: Color {
            switch self {
            case .primary: DSColor.textPrimary
            case .link: DSColor.link
            case .secondary: DSColor.textSecondary
            }
        }
    }

    let text: String
    let tone: Tone

    init(_ text: String, tone: Tone = .primary) {
        self.text = text
        self.tone = tone
    }

    var body: some View {
        Text(text)
            .font(DSType.code)
            .foregroundStyle(tone.color)
    }

    /// Creates an `AttributedString` fragment for embedding inline code inside prose `Text`.
    nonisolated static func attributed(_ text: String, tone: Tone = .primary) -> AttributedString {
        var result = AttributedString(text)
        result.font = DSType.code
        result.foregroundColor = tone.color
        return result
    }
}

// MARK: - Space-Only Wrapping Engine

/// Pure, monospace space-wrapping helper that wraps lines strictly at spaces with a hanging indent
/// and never splits an unbroken token mid-word.
nonisolated enum DSCodeWrapper {
    struct VisualLine: Equatable, Sendable {
        /// Whether this visual line is a wrapped continuation of a logical line.
        let isContinuation: Bool
        /// Rendered text including leading/hanging indentation spaces.
        let text: String
        /// Length in characters (monospace column width).
        let columnCount: Int
    }

    /// Wraps a single logical line at space boundaries with a hanging indent (`leadingSpaces + extraIndent`).
    /// Never breaks mid-word: an unbroken token wider than `maxColumns` stays intact on its own line.
    static func wrapLine(
        _ line: String,
        maxColumns: Int,
        extraHangingIndent: Int = 2
    ) -> [VisualLine] {
        let limit = max(12, maxColumns)
        if line.isEmpty {
            return [VisualLine(isContinuation: false, text: "", columnCount: 0)]
        }

        let leadingCount = line.prefix(while: { $0 == " " }).count
        let body = String(line.dropFirst(leadingCount))
        if body.isEmpty {
            return [VisualLine(isContinuation: false, text: line, columnCount: line.count)]
        }

        let maxIndent = max(2, limit / 3)
        let firstIndent = String(repeating: " ", count: leadingCount)
        let hangingCount = min(leadingCount + extraHangingIndent, maxIndent)
        let hangingIndent = String(repeating: " ", count: hangingCount)

        // Split strictly at space boundaries while preserving multiple internal spaces.
        var tokens: [(spacesBefore: Int, word: String)] = []
        var idx = body.startIndex
        var pendingSpaces = 0
        while idx < body.endIndex {
            if body[idx] == " " {
                pendingSpaces += 1
                idx = body.index(after: idx)
            } else {
                let start = idx
                while idx < body.endIndex && body[idx] != " " {
                    idx = body.index(after: idx)
                }
                tokens.append((pendingSpaces, String(body[start..<idx])))
                pendingSpaces = 0
            }
        }

        var result: [VisualLine] = []
        var current = firstIndent
        var isContinuation = false
        var hasContent = false

        for token in tokens {
            let sep = hasContent ? String(repeating: " ", count: max(1, token.spacesBefore)) : ""
            let candidateLength = current.count + sep.count + token.word.count

            if hasContent && candidateLength > limit {
                result.append(VisualLine(isContinuation: isContinuation, text: current, columnCount: current.count))
                isContinuation = true
                current = hangingIndent + token.word
                hasContent = true
            } else {
                current += sep + token.word
                hasContent = true
            }
        }

        if hasContent || result.isEmpty {
            result.append(VisualLine(isContinuation: isContinuation, text: current, columnCount: current.count))
        }

        return result
    }
}

// MARK: - Code Block View

/// One logical line inside `DSCodeBlock`, with optional line number and semantic row highlight.
struct DSCodeLine: Identifiable, Sendable {
    enum Highlight: Sendable {
        case none
        case added
        case removed
        case focused

        var backgroundColor: Color {
            switch self {
            case .none: .clear
            case .added: DSColor.statusSuccessSoft
            case .removed: DSColor.statusErrorSoft
            case .focused: DSColor.accentSoft
            }
        }
    }

    let id: Int
    let lineNumber: Int?
    let text: String
    let highlight: Highlight

    init(id: Int, lineNumber: Int? = nil, text: String, highlight: Highlight = .none) {
        self.id = id
        self.lineNumber = lineNumber
        self.text = text
        self.highlight = highlight
    }
}

/// Monospace code block that wraps at spaces with a hanging indent and never breaks mid-word.
/// Unbroken tokens wider than the viewport remain intact and scroll horizontally.
struct DSCodeBlock: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var measuredWidth: CGFloat = 320

    let lines: [DSCodeLine]
    let showsLineNumbers: Bool
    let wrapsLines: Bool
    let showsCardBackground: Bool

    init(
        _ code: String,
        showsLineNumbers: Bool = false,
        startingLineNumber: Int = 1,
        wrapsLines: Bool = true,
        showsCardBackground: Bool = true
    ) {
        let split = Self.textMarks(code).split(separator: "\n", omittingEmptySubsequences: false)
        self.lines = split.enumerated().map { offset, slice in
            DSCodeLine(
                id: offset,
                lineNumber: showsLineNumbers ? startingLineNumber + offset : nil,
                text: String(slice)
            )
        }
        self.showsLineNumbers = showsLineNumbers
        self.wrapsLines = wrapsLines
        self.showsCardBackground = showsCardBackground
    }

    /// The info mark tools print (`ℹ tests 6`) is drawn as a blue emoji square unless it is marked as text.
    nonisolated static func textMarks(_ text: String) -> String {
        guard text.unicodeScalars.contains("\u{2139}") else { return text }
        var result = String.UnicodeScalarView()
        var afterInfo = false
        for scalar in text.unicodeScalars {
            if afterInfo, scalar == "\u{FE0F}" || scalar == "\u{FE0E}" {
                afterInfo = false
                continue
            }
            result.append(scalar)
            afterInfo = scalar == "\u{2139}"
            if afterInfo { result.append("\u{FE0E}") }
        }
        return String(result)
    }

    init(
        lines: [DSCodeLine],
        showsLineNumbers: Bool = true,
        wrapsLines: Bool = true,
        showsCardBackground: Bool = true
    ) {
        self.lines = lines
        self.showsLineNumbers = showsLineNumbers
        self.wrapsLines = wrapsLines
        self.showsCardBackground = showsCardBackground
    }

    var body: some View {
        let advance = characterAdvance
        let gutterWidth = showsLineNumbers ? gutterWidth(advance: advance) : 0
        let contentInset = showsCardBackground ? DSSpacing.lg * 2 : 0
        let availableCodeWidth = max(120, measuredWidth - contentInset - gutterWidth)
        let columns = max(14, Int(floor(availableCodeWidth / advance)))

        let rendered: [(line: DSCodeLine, visual: [DSCodeWrapper.VisualLine])] = lines.map { line in
            if wrapsLines {
                (line, DSCodeWrapper.wrapLine(line.text, maxColumns: columns))
            } else {
                (line, [DSCodeWrapper.VisualLine(isContinuation: false, text: line.text, columnCount: line.text.count)])
            }
        }

        let maxCols = rendered.lazy.flatMap(\.visual).map(\.columnCount).max() ?? 0
        let needsHorizontalScroll = !wrapsLines || maxCols > columns
        let minRowWidth = max(
            measuredWidth,
            CGFloat(maxCols) * advance + gutterWidth + (showsCardBackground ? DSSpacing.md * 2 : 0)
        )

        Group {
            if needsHorizontalScroll {
                ScrollView(.horizontal, showsIndicators: true) {
                    codeRows(rendered: rendered, gutterWidth: gutterWidth, minRowWidth: minRowWidth, allowOverflow: true)
                }
            } else {
                codeRows(rendered: rendered, gutterWidth: gutterWidth, minRowWidth: measuredWidth, allowOverflow: false)
            }
        }
        .padding(.vertical, showsCardBackground ? DSSpacing.md : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            if showsCardBackground {
                RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                    .fill(DSColor.surface)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: showsCardBackground ? DSRadius.block : 0, style: .continuous))
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { width in
            if width > 0 {
                measuredWidth = width
            }
        }
    }

    private func codeRows(
        rendered: [(line: DSCodeLine, visual: [DSCodeWrapper.VisualLine])],
        gutterWidth: CGFloat,
        minRowWidth: CGFloat,
        allowOverflow: Bool
    ) -> some View {
        // Lazy, so a 2,000-line output lays out only the rows on screen when its scroll view scrolls up and down.
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(rendered, id: \.line.id) { pair in
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(pair.visual.enumerated()), id: \.offset) { offset, visualLine in
                        HStack(alignment: .firstTextBaseline, spacing: 0) {
                            if showsLineNumbers {
                                let gutterText = offset == 0 ? (pair.line.lineNumber.map(String.init) ?? " ") : " "
                                Text(gutterText)
                                    .font(DSType.codeSmall)
                                    .monospacedDigit()
                                    .foregroundStyle(DSColor.textTertiary)
                                    .frame(width: gutterWidth - DSSpacing.sm, alignment: .trailing)
                                    .padding(.trailing, DSSpacing.sm)
                                    .accessibilityHidden(true)
                            }

                            Text(visualLine.text.isEmpty ? " " : visualLine.text)
                                .font(DSType.codeSmall)
                                .foregroundStyle(DSColor.textPrimary)
                                .lineLimit(1)
                                .fixedSize(horizontal: allowOverflow, vertical: false)
                                .frame(maxWidth: allowOverflow ? nil : .infinity, alignment: .leading)
                        }
                        .padding(.horizontal, showsCardBackground ? DSSpacing.md : 0)
                        .padding(.vertical, DSSpacing.lineGap)
                    }
                }
                .frame(minWidth: minRowWidth, alignment: .leading)
                .background(pair.line.highlight.backgroundColor)
                .overlay(alignment: .leading) {
                    if pair.line.highlight == .focused {
                        Rectangle()
                            .fill(DSColor.accent)
                            .frame(width: 3)
                    }
                }
            }
        }
        .textSelection(.enabled)
    }

    /// The advance of `DSType.codeSmall` (OpenMono 13pt) at the current Dynamic Type size, measured once per size.
    private var characterAdvance: CGFloat {
        if let advance = Self.advances[dynamicTypeSize] { return advance }
        let traits = UITraitCollection(preferredContentSizeCategory: uiContentSizeCategory)
        let uiFont = DSType.scaledMonoUIFont(baseSize: 13, textStyle: .footnote, traitCollection: traits)
        let advance = max(6, ("M" as NSString).size(withAttributes: [.font: uiFont]).width)
        Self.advances[dynamicTypeSize] = advance
        return advance
    }

    private static var advances: [DynamicTypeSize: CGFloat] = [:]

    private func gutterWidth(advance: CGFloat) -> CGFloat {
        let maxNumber = lines.compactMap(\.lineNumber).max() ?? 99
        let digits = max(2, String(maxNumber).count)
        return CGFloat(digits) * advance + DSSpacing.lg
    }

    private var uiContentSizeCategory: UIContentSizeCategory {
        switch dynamicTypeSize {
        case .xSmall: .extraSmall
        case .small: .small
        case .medium: .medium
        case .large: .large
        case .xLarge: .extraLarge
        case .xxLarge: .extraExtraLarge
        case .xxxLarge: .extraExtraExtraLarge
        case .accessibility1: .accessibilityMedium
        case .accessibility2: .accessibilityLarge
        case .accessibility3: .accessibilityExtraLarge
        case .accessibility4: .accessibilityExtraExtraLarge
        case .accessibility5: .accessibilityExtraExtraExtraLarge
        @unknown default: .large
        }
    }
}
