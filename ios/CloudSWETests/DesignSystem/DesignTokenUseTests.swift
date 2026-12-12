import Foundation
import Testing

/// Reads the app's own source and fails when a screen steps off the type or spacing scale: a raw number in
/// `.padding(`, `spacing:` or `EdgeInsets(`, a font on text that isn't a `DSType` token, or a weight outside the set.
/// The rules themselves are in the doc comments of `DSType` (Typography.swift) and `DSSpacing` (Metrics.swift).
@Suite struct DesignTokenUseTests {
    @Test func paddingAndSpacingTakeTokens() throws {
        let found = try Self.appSources().flatMap { TokenScan.rawSpacing(in: $0.text, file: $0.name) }
        #expect(found.isEmpty, "Use a DSSpacing step, or a sum of tokens:\n\(found.joined(separator: "\n"))")
    }

    @Test func textFontsAreTokens() throws {
        let found = try Self.appSources()
            .filter { $0.name != "DesignSystem/Typography.swift" }
            .flatMap { TokenScan.fontsOffTheScale(in: $0.text, file: $0.name) }
        #expect(found.isEmpty, "Use a DSType token. Only an SF Symbol takes `.system`:\n\(found.joined(separator: "\n"))")
    }

    @Test func weightsStayRegularAndSemibold() throws {
        let found = try Self.appSources()
            .filter { $0.name != "DesignSystem/Typography.swift" }
            .flatMap { TokenScan.weightsOffTheScale(in: $0.text, file: $0.name) }
        #expect(found.isEmpty, "Text is regular or semibold; bold is the screen title's:\n\(found.joined(separator: "\n"))")
    }

    /// The scan finds what it looks for: without this, an empty result could mean a scan that matches nothing.
    @Test func theScanCatchesEachKindOfSlip() {
        let slips = """
            VStack(alignment: .leading, spacing: 6) {
                Text("Title")
                    .font(.system(size: 15))
                    .padding(.horizontal, 14)
                Text("Detail")
                    .font(.footnote)
                    .bold()
                    .padding(
                        .top,
                        isFirst ? 0 : 10
                    )
                Text("More").fontWeight(.medium)
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                Text("Custom").font(.custom("Allo-Medium", size: 15))
            }
            """
        #expect(TokenScan.rawSpacing(in: slips, file: "Slips.swift").count == 4)
        #expect(TokenScan.fontsOffTheScale(in: slips, file: "Slips.swift").count == 3)
        #expect(TokenScan.weightsOffTheScale(in: slips, file: "Slips.swift").count == 2)
    }

    @Test func theScanAllowsTokensZeroAndSymbols() {
        let fine = """
            // A comment may say .padding(12) or spacing: 6.
            VStack(spacing: 0) {
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .padding(.leading, DSSpacing.lg + (showsIcon ? Self.iconWidth + DSSpacing.md : 0))
                Text(title)
                    .font(isRead ? DSType.body : DSType.bodyStrong)
                    .padding(.top, index == 0 ? 0 : Self.gap(before: row, after: rows[index - 1]))
                Text(query).fontWeight(.semibold)
            }
            .padding(-DSSpacing.xs)
            """
        #expect(TokenScan.rawSpacing(in: fine, file: "Fine.swift").isEmpty)
        #expect(TokenScan.fontsOffTheScale(in: fine, file: "Fine.swift").isEmpty)
        #expect(TokenScan.weightsOffTheScale(in: fine, file: "Fine.swift").isEmpty)
    }

    // MARK: Sources

    /// Every Swift file of the app, read from the checkout the tests were built from.
    private static func appSources() throws -> [(name: String, text: String)] {
        let root = URL(filePath: #filePath)
            .deletingLastPathComponent()  // DesignSystem
            .deletingLastPathComponent()  // CloudSWETests
            .deletingLastPathComponent()  // ios
            .appending(path: "CloudSWE")
        let files = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)?
            .compactMap { $0 as? URL }
            .filter { $0.pathExtension == "swift" } ?? []
        #expect(files.count > 100, "The app's source wasn't found at \(root.path)")
        return try files.map { file in
            (String(file.path.dropFirst(root.path.count + 1)), try String(contentsOf: file, encoding: .utf8))
        }
    }
}

/// The scans, over one file's text. Each returns a `file:line: what` string per slip.
private nonisolated enum TokenScan {
    static func rawSpacing(in source: String, file: String) -> [String] {
        let text = withoutComments(source)
        var found: [String] = []
        for call in [".padding(", "EdgeInsets("] {
            for start in text.ranges(of: call).map(\.upperBound) {
                let arguments = balanced(text, from: start)
                if hasRawNumber(arguments) { found.append(slip(file, text, start, call + arguments + ")")) }
            }
        }
        for start in text.ranges(of: "spacing:").map(\.upperBound) {
            let value = argument(text, from: start)
            if hasRawNumber(value) { found.append(slip(file, text, start, "spacing:" + value)) }
        }
        return found
    }

    static func fontsOffTheScale(in source: String, file: String) -> [String] {
        let lines = withoutComments(source).split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var found: [String] = []
        for (index, line) in lines.enumerated() {
            let systemOrCustom = line.contains(".font(.system(") || line.contains(".custom(\"")
            // `.font(.body)`, `.font(.caption2)`: a system text style.
            let textStyle = line.firstMatch(of: /\.font\(\.[a-z][A-Za-z0-9]*\)/) != nil
            guard systemOrCustom || textStyle else { continue }
            // Walk up the modifier chain to the view it styles: only an SF Symbol may take a system font.
            var head = index
            while head > 0, lines[head].trimmingCharacters(in: .whitespaces).hasPrefix(".") { head -= 1 }
            let onSymbol = lines[head].contains("Image(") && line.contains(".font(.system(")
            if !onSymbol { found.append("\(file):\(index + 1): \(line.trimmingCharacters(in: .whitespaces))") }
        }
        return found
    }

    static func weightsOffTheScale(in source: String, file: String) -> [String] {
        let lines = withoutComments(source).split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var found: [String] = []
        for (index, line) in lines.enumerated() {
            let bold = line.contains(".bold()")
            let weight = line.matches(of: /\.fontWeight\(\.([a-z]+)\)/).contains { !["regular", "semibold"].contains(String($0.1)) }
            // `DSType.body.weight(.medium)`: a token restyled in place.
            let restyled = line.firstMatch(of: /DSType\.[A-Za-z]+\.(weight|bold|italic)\(/) != nil
            if bold || weight || restyled {
                found.append("\(file):\(index + 1): \(line.trimmingCharacters(in: .whitespaces))")
            }
        }
        return found
    }

    // MARK: Reading

    /// The text with `//` comments blanked, so a rule quoted in a doc comment isn't a slip. Line numbers stay.
    private static func withoutComments(_ source: String) -> String {
        source.split(separator: "\n", omittingEmptySubsequences: false)
            .map { line in
                guard let comment = line.firstRange(of: /(^|\s)\/\/.*/) else { return String(line) }
                return String(line[..<comment.lowerBound])
            }
            .joined(separator: "\n")
    }

    /// What is inside the parenthesis that opened just before `start`.
    private static func balanced(_ text: String, from start: String.Index) -> String {
        var depth = 1
        var index = start
        while index < text.endIndex {
            if text[index] == "(" { depth += 1 }
            if text[index] == ")" {
                depth -= 1
                if depth == 0 { break }
            }
            index = text.index(after: index)
        }
        return String(text[start..<index])
    }

    /// One argument's value: up to the comma or closing parenthesis that ends it.
    private static func argument(_ text: String, from start: String.Index) -> String {
        var depth = 0
        var index = start
        while index < text.endIndex {
            let character = text[index]
            if character == "(" { depth += 1 }
            if character == ")" {
                if depth == 0 { break }
                depth -= 1
            }
            if character == ",", depth == 0 { break }
            index = text.index(after: index)
        }
        return String(text[start..<index])
    }

    /// Whether the expression holds a number other than `0`, once names (`DSSpacing.md`, `rows`) and subscripts
    /// (`rows[index - 1]`) are taken out.
    private static func hasRawNumber(_ expression: String) -> Bool {
        let bare = expression
            .replacing(/\[[^\]]*\]/, with: "")
            .replacing(/[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*/, with: "")
        return bare.matches(of: /\d+(\.\d+)?/).contains { Double($0.0) != 0 }
    }

    private static func slip(_ file: String, _ text: String, _ at: String.Index, _ what: String) -> String {
        let line = text[..<at].count(where: { $0 == "\n" }) + 1
        let oneLine = what.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return "\(file):\(line): \(oneLine.prefix(90))"
    }
}
