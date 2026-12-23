import SwiftUI
import UIKit

/// The app's whole type scale. Every text in the app takes one of these tokens; nothing sets a size of its own.
///
/// Allo for every word of text, in six sizes (34, 20, 17, 15, 13, 11) and two weights: regular for reading and
/// semibold for emphasis. Bold is only for the screen title and the sign-in wordmark. OpenMono only for code, in
/// three sizes (17, 15, 13): commands and their output, file names and paths, branches, commit SHAs,
/// environment-variable and secret names and values, hosts and URLs. A repository's name is a name, so it is Allo.
/// A number that must not jitter (a timer, a count, a diff stat) is Allo with `.monospacedDigit()`, never mono.
///
/// Pick a token by what the text is, not by how big it should look:
///
/// | The text is                                                              | Token            |
/// | ------------------------------------------------------------------------ | ---------------- |
/// | A tab's large title                                                      | `screenTitle`    |
/// | The headline of a card, a sheet or an empty state                        | `title`          |
/// | A row's title, message prose, typed input                                | `body`           |
/// | An unread row's title, a bar or sheet title, a large button              | `bodyStrong`     |
/// | A line under a title (a preview, a description, a tool step), a row's value | `detail`      |
/// | A chip, a compact or text button, a banner's title                       | `detailStrong`   |
/// | A time, a footer, a hint                                                 | `footnote`       |
/// | A section header or kicker, a small text button, a status tag            | `footnoteStrong` |
///
/// Three rules place the rest. A line under a title, or a value beside it, is one size down from the title:
/// `detail` under `body`, `footnote` under `detail`, `codeSmall` beside `code`. Code inside a sentence is one size
/// down from the words around it: `code` in `body`, `codeSmall` in `detail` or `footnote`. A count set in a line of
/// text (a chip's count, a diff stat) takes that line's size.
///
/// Semibold marks what is new or under way (an unread chat, the to-do being worked on), never what is selected: a
/// checkmark or a fill says that, so a row or chip keeps its width when it is picked.
nonisolated enum DSType {
    /// The sign-in wordmark, the one size outside the scale.
    static let wordmark = font(.alloBold, 56, .largeTitle)
    static let screenTitle = font(.alloBold, 34, .largeTitle)
    static let title = font(.alloSemibold, 20, .title3)
    /// Also the font of any text that sets none, through the root view.
    static let body = font(.alloRegular, 17, .body)
    static let bodyStrong = font(.alloSemibold, 17, .body)
    static let detail = font(.alloRegular, 15, .subheadline)
    static let detailStrong = font(.alloSemibold, 15, .subheadline)
    static let footnote = font(.alloRegular, 13, .footnote)
    static let footnoteStrong = font(.alloSemibold, 13, .footnote)

    /// A secret's or variable's name as a card's headline. It sits level with `title`.
    static let codeTitle = font(.monoSemibold, 17, .body)
    /// Code in body text, a file name in a row, a branch, an environment variable's name.
    static let code = font(.monoRegular, 15, .subheadline)
    /// A command as a headline, the open file's name.
    static let codeStrong = font(.monoSemibold, 15, .subheadline)
    /// Code blocks, command output, a variable's value, and a path, host or SHA inside a line of small text. The code
    /// viewer's web page uses the same size (`ios/web/src/style.css`).
    static let codeSmall = font(.monoRegular, 13, .footnote)

    /// The faces the app bundles, by PostScript name.
    enum Face: String, CaseIterable {
        case alloRegular = "Allo-Regular"
        case alloSemibold = "Allo-SemiBold"
        case alloBold = "Allo-Bold"
        case monoRegular = "OpenMono-Regular"
        case monoSemibold = "OpenMono-SemiBold"
    }

    /// For UIKit chrome and for measuring. It follows the text size only when it is `scaledFor` a text style.
    static func uiFont(_ face: Face, size: CGFloat, scaledFor style: UIFont.TextStyle? = nil) -> UIFont {
        guard let font = UIFont(name: face.rawValue, size: size) else {
            preconditionFailure("\(face.rawValue) is not bundled: check DesignSystem/Fonts and UIAppFonts in Info.plist")
        }
        return style.map { UIFontMetrics(forTextStyle: $0).scaledFont(for: font) } ?? font
    }

    private static func font(_ face: Face, _ size: CGFloat, _ style: Font.TextStyle) -> Font {
        .custom(face.rawValue, size: size, relativeTo: style)
    }
}

// The text styles that are more than a font: tracking, case and colour go with them.
extension View {
    /// A tab's large title. Large text is tracked tighter.
    func dsScreenTitleStyle() -> some View {
        font(DSType.screenTitle)
            .tracking(-0.85)
            .foregroundStyle(DSColor.textPrimary)
    }

    func dsWordmarkStyle() -> some View {
        font(DSType.wordmark)
            .tracking(-1.12)
            .foregroundStyle(DSColor.textPrimary)
    }

    /// The one section header and kicker style.
    func dsSectionHeaderStyle() -> some View {
        font(DSType.footnoteStrong)
            .tracking(0.52)
            .textCase(.uppercase)
            .foregroundStyle(DSColor.textSecondary)
    }
}
