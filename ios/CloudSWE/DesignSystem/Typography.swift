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
/// | A count in a badge                                                       | `badge`          |
///
/// Three rules place the rest. A line under a title, or a value beside it, is one size down from the title:
/// `detail` under `body`, `footnote` under `detail`, `codeSmall` beside `code`. Code inside a sentence is one size
/// down from the words around it: `code` in `body`, `codeSmall` in `detail` or `footnote`. A count set in a line of
/// text (a chip's count, a diff stat) takes that line's size.
///
/// Semibold marks what is new or under way (an unread chat, the to-do being worked on), never what is selected: a
/// checkmark or a fill says that, so a row or chip keeps its width when it is picked.
nonisolated enum DSType {
    // MARK: - Allo: every word of text

    /// The sign-in wordmark: 56pt bold. The one size outside the scale.
    static let wordmark = allo(.bold, 56, relativeTo: .largeTitle)

    /// A tab's large title ("Chats", "Inbox", "Settings"): 34pt bold.
    static let screenTitle = allo(.bold, 34, relativeTo: .largeTitle)

    /// The headline of a card, a sheet or an empty state: 20pt semibold.
    static let title = allo(.semibold, 20, relativeTo: .title3)

    /// A row's title, message prose and typed input, and any text without its own font: 17pt regular.
    static let body = allo(.regular, 17, relativeTo: .body)

    /// An unread row's title, a navigation bar or sheet title, and a large button: 17pt semibold.
    static let bodyStrong = allo(.semibold, 17, relativeTo: .body)

    /// A line under a title (a chat's preview, an option's description, a tool step), a row's value and empty-state
    /// copy: 15pt regular.
    static let detail = allo(.regular, 15, relativeTo: .subheadline)

    /// A chip, a compact or text button, the title pill and a banner's title: 15pt semibold.
    static let detailStrong = allo(.semibold, 15, relativeTo: .subheadline)

    /// A time, a footer and a hint: 13pt regular.
    static let footnote = allo(.regular, 13, relativeTo: .footnote)

    /// A section header or kicker (through `dsSectionHeaderStyle()`), a small text button and a status tag: 13pt
    /// semibold.
    static let footnoteStrong = allo(.semibold, 13, relativeTo: .footnote)

    /// A count in a badge: 11pt semibold.
    static let badge = allo(.semibold, 11, relativeTo: .caption2)

    // MARK: - OpenMono: code only

    /// A secret's or variable's name as a card's headline: 17pt semibold mono, which sits level with `title`.
    static let codeTitle = mono(.semibold, 17, relativeTo: .body)

    /// Code in body text, a file name in a row, a branch, an environment variable's name: 15pt regular mono.
    static let code = mono(.regular, 15, relativeTo: .subheadline)

    /// A command as a headline, the open file's name: 15pt semibold mono.
    static let codeStrong = mono(.semibold, 15, relativeTo: .subheadline)

    /// Code blocks, command output, line numbers, a variable's value, and a path, host or SHA inside a line of small
    /// text: 13pt regular mono. The code viewer's web page uses the same size (`ios/web/src/style.css`).
    static let codeSmall = mono(.regular, 13, relativeTo: .footnote)

    // MARK: - Font files

    /// The Allo faces the app bundles. Each is a static file at Allo's Text optical size.
    enum AlloWeight: CaseIterable {
        case regular, semibold, bold

        var postScriptName: String {
            switch self {
            case .regular: "Allo-Regular"
            case .semibold: "Allo-SemiBold"
            case .bold: "Allo-Bold"
            }
        }
    }

    /// The OpenMono faces the app bundles (Normal width, upright).
    enum MonoWeight: CaseIterable {
        case regular, semibold

        var postScriptName: String {
            switch self {
            case .regular: "OpenMono-Regular"
            case .semibold: "OpenMono-SemiBold"
            }
        }
    }

    // MARK: - UIFont Bridge

    /// A Dynamic Type-scaled OpenMono UIFont at the given base point size, for monospace layout measurement.
    static func scaledMonoUIFont(
        _ weight: MonoWeight = .regular,
        baseSize: CGFloat,
        textStyle: UIFont.TextStyle = .footnote,
        traitCollection: UITraitCollection? = nil
    ) -> UIFont {
        scaled(uiFont(weight.postScriptName, size: baseSize), textStyle: textStyle, traitCollection: traitCollection)
    }

    /// Allo at a fixed size, for UIKit chrome that doesn't follow Dynamic Type (tab bar labels).
    static func alloUIFont(_ weight: AlloWeight, size: CGFloat) -> UIFont {
        uiFont(weight.postScriptName, size: size)
    }

    /// A Dynamic Type-scaled Allo UIFont, for UIKit chrome the app can't style through SwiftUI.
    static func scaledAlloUIFont(
        _ weight: AlloWeight,
        baseSize: CGFloat,
        textStyle: UIFont.TextStyle,
        traitCollection: UITraitCollection? = nil
    ) -> UIFont {
        scaled(uiFont(weight.postScriptName, size: baseSize), textStyle: textStyle, traitCollection: traitCollection)
    }

    // MARK: - Helpers

    private static func allo(_ weight: AlloWeight, _ size: CGFloat, relativeTo style: Font.TextStyle) -> Font {
        DesignSystem.registerFonts()
        return .custom(weight.postScriptName, size: size, relativeTo: style)
    }

    private static func mono(_ weight: MonoWeight, _ size: CGFloat, relativeTo style: Font.TextStyle) -> Font {
        DesignSystem.registerFonts()
        return .custom(weight.postScriptName, size: size, relativeTo: style)
    }

    private static func uiFont(_ name: String, size: CGFloat) -> UIFont {
        DesignSystem.registerFonts()
        guard let font = UIFont(name: name, size: size) else {
            preconditionFailure("\(name) is not bundled: check DesignSystem/Fonts and DesignSystem.registerFonts()")
        }
        return font
    }

    private static func scaled(
        _ font: UIFont, textStyle: UIFont.TextStyle, traitCollection: UITraitCollection?
    ) -> UIFont {
        let metrics = UIFontMetrics(forTextStyle: textStyle)
        if let traitCollection {
            return metrics.scaledFont(for: font, compatibleWith: traitCollection)
        }
        return metrics.scaledFont(for: font)
    }
}

/// The text styles that are more than a font: tracking, case and colour go with them.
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

    /// The one section header and kicker style ("ACTIVE", "MODEL", "LANDS AT THE NEXT STEP"): small capitals are
    /// tracked wider.
    func dsSectionHeaderStyle() -> some View {
        font(DSType.footnoteStrong)
            .tracking(0.52)
            .textCase(.uppercase)
            .foregroundStyle(DSColor.textSecondary)
    }
}
