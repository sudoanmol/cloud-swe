import SwiftUI
import UIKit

/// Dynamic Type-scaled typography tokens matching the board's size scale.
/// Allo for every word of text, OpenMono only for code: commands and their output, file names and paths, branches,
/// commit SHAs, environment-variable and secret names, and repository slugs. A number that must not jitter (a timer,
/// a count, a diff stat) is Allo with `.monospacedDigit()`, never mono.
nonisolated enum DSType {
    // MARK: - Brand & Display

    /// Sign in screen wordmark: Allo Bold 56pt.
    static let brandWordmark = allo(.bold, 56, relativeTo: .largeTitle)

    /// Top-level screen title ("Chats", "Inbox", "Settings", "Search"): 34pt bold (`.largeTitle`).
    static let screenTitle = allo(.bold, 34, relativeTo: .largeTitle)

    /// Docked request card headline and Work Log sheet title: 20pt bold (`.title3`).
    static let cardTitle = allo(.bold, 20, relativeTo: .title3)

    /// Empty state headline ("No chats yet", "Nothing needs you"): 20pt semibold (`.title3`).
    static let emptyTitle = allo(.semibold, 20, relativeTo: .title3)

    /// Sign in tagline and New Chat composer body: 19pt regular, scaled relative to `.title3`.
    static let leadBody = allo(.regular, 19, relativeTo: .title3)

    // MARK: - Rows & Body

    /// Settings rows, Menu rows, Session panel rows, composer input, and any text without its own font: 17pt regular
    /// (`.body`).
    static let rowTitle = allo(.regular, 17, relativeTo: .body)

    /// Read chat row title and destructive button rows: 17pt medium (`.body`).
    static let rowTitleMedium = allo(.medium, 17, relativeTo: .body)

    /// Unread/active chat row title, nav/sheet titles, and full-width primary buttons: 17pt semibold (`.body`).
    static let rowTitleSemibold = allo(.semibold, 17, relativeTo: .body)

    /// Chat message prose (user bubble and assistant reply), and settings row values: 16pt regular (`.callout`).
    static let body = allo(.regular, 16, relativeTo: .callout)

    /// Answered question text and add-item accent rows: 16pt medium (`.callout`).
    static let bodyMedium = allo(.medium, 16, relativeTo: .callout)

    /// Inbox card title, option row title, and regular pill CTAs: 16pt semibold (`.callout`).
    static let bodySemibold = allo(.semibold, 16, relativeTo: .callout)

    /// Chat row preview, empty-state copy, and tool verb: 15pt regular (`.subheadline`).
    static let subheadline = allo(.regular, 15, relativeTo: .subheadline)

    /// Status subtitle ("Needs you · 2 requests"), to-do strip, segmented control, and the saved API key: 15pt
    /// medium (`.subheadline`).
    static let subheadlineMedium = allo(.medium, 15, relativeTo: .subheadline)

    /// Title pill heading, compact pill buttons, and retry banner title: 15pt semibold (`.subheadline`).
    static let subheadlineSemibold = allo(.semibold, 15, relativeTo: .subheadline)

    // MARK: - Captions & Kickers

    /// Relative timestamps, inbox subtitle, option descriptions, and regular diff counts: 14pt regular, scaled
    /// relative to `.subheadline`.
    static let caption = allo(.regular, 14, relativeTo: .subheadline)

    /// Unselected filter chip, metadata chip, and working timer: 14pt medium, scaled relative to `.subheadline`.
    static let captionMedium = allo(.medium, 14, relativeTo: .subheadline)

    /// Selected filter chip, chip badge count, and model chip name: 14pt semibold, scaled relative to `.subheadline`.
    static let captionSemibold = allo(.semibold, 14, relativeTo: .subheadline)

    /// Uppercase section header ("ACTIVE", "TODAY", "MODEL"): 13pt semibold (`.footnote`).
    static let sectionHeader = allo(.semibold, 13, relativeTo: .footnote)

    /// Banner descriptions, footnotes, secondary timestamps, compact diff counts, and the voice timer: 13pt regular
    /// (`.footnote`).
    static let footnote = allo(.regular, 13, relativeTo: .footnote)

    /// Running command elapsed time and panel subtitle: 13pt medium (`.footnote`).
    static let footnoteMedium = allo(.medium, 13, relativeTo: .footnote)

    /// Request kicker ("Secret request", "Fake clock"), pager ("1 of 2"), and exit badges: 13pt semibold (`.footnote`).
    static let footnoteSemibold = allo(.semibold, 13, relativeTo: .footnote)

    /// Settings footer version line: 12pt regular (`.caption`).
    static let microRegular = allo(.regular, 12, relativeTo: .caption)

    /// Title pill status line ("Running · cloud-swe"): 12pt medium (`.caption`).
    static let micro = allo(.medium, 12, relativeTo: .caption)

    /// Uppercase strip kicker ("LANDS AT THE NEXT STEP"): 12pt semibold (`.caption`).
    static let microKicker = allo(.semibold, 12, relativeTo: .caption)

    /// Tab bar notification badge count: 11pt bold (`.caption2`).
    static let badge = allo(.bold, 11, relativeTo: .caption2)

    /// Account monogram inside its 40pt badge: 19pt bold at a fixed size, because it is decoration that must stay
    /// inside the badge at every text size.
    static let monogram: Font = {
        DesignSystem.registerFonts()
        return .custom(AlloWeight.bold.postScriptName, fixedSize: 19)
    }()

    // MARK: - Monospace (OpenMono): code only

    /// Secret name heading on Secret request card: 19pt semibold mono.
    static let monoTitle = mono(.semibold, 19, relativeTo: .title3)

    /// Command headline (`$ pnpm ...`) in Command output sheet: 16pt medium mono.
    static let monoCommandLarge = mono(.medium, 16, relativeTo: .callout)

    /// Background command title row and a selected branch: 15pt medium mono.
    static let monoRow = mono(.medium, 15, relativeTo: .subheadline)

    /// Inline code, file names, environment-variable names and values: 14pt regular mono.
    static let monoBody = mono(.regular, 14, relativeTo: .subheadline)

    /// Work log command row: 14pt medium mono.
    static let monoBodyMedium = mono(.medium, 14, relativeTo: .subheadline)

    /// File viewer header file name: 14pt semibold mono.
    static let monoBodySemibold = mono(.semibold, 14, relativeTo: .subheadline)

    /// Running command pill, branch chips, hosts, and paths in a line of text: 13pt regular mono.
    static let monoCode = mono(.regular, 13, relativeTo: .footnote)

    /// Diff file card path header: 13pt medium mono.
    static let monoCodeMedium = mono(.medium, 13, relativeTo: .footnote)

    /// Chat row repository label, code block lines, and command output: 12pt regular mono.
    static let monoSmall = mono(.regular, 12, relativeTo: .caption)

    /// Modified file status letter ("M"): 12pt semibold mono.
    static let monoSmallSemibold = mono(.semibold, 12, relativeTo: .caption)

    /// Diff/file gutter line numbers and file header directory path: 11pt regular mono.
    static let monoLineNumber = mono(.regular, 11, relativeTo: .caption2)

    // MARK: - Font files

    /// The Allo faces the app bundles. Each is a static file at Allo's Text optical size.
    enum AlloWeight: CaseIterable {
        case regular, medium, semibold, bold

        var postScriptName: String {
            switch self {
            case .regular: "Allo-Regular"
            case .medium: "Allo-Medium"
            case .semibold: "Allo-SemiBold"
            case .bold: "Allo-Bold"
            }
        }
    }

    /// The OpenMono faces the app bundles (Normal width, upright).
    enum MonoWeight: CaseIterable {
        case regular, medium, semibold

        var postScriptName: String {
            switch self {
            case .regular: "OpenMono-Regular"
            case .medium: "OpenMono-Medium"
            case .semibold: "OpenMono-SemiBold"
            }
        }
    }

    // MARK: - UIFont Bridge

    /// A Dynamic Type-scaled OpenMono UIFont at the given base point size, for monospace layout measurement.
    static func scaledMonoUIFont(
        _ weight: MonoWeight = .regular,
        baseSize: CGFloat,
        textStyle: UIFont.TextStyle = .caption1,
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

/// Applies board-matched tracking, casing, and colour for named text styles.
extension View {
    func dsScreenTitleStyle() -> some View {
        font(DSType.screenTitle)
            .tracking(-0.85)
            .foregroundStyle(DSColor.textPrimary)
    }

    func dsBrandWordmarkStyle() -> some View {
        font(DSType.brandWordmark)
            .tracking(-1.12)
            .foregroundStyle(DSColor.textPrimary)
    }

    func dsSectionHeaderStyle() -> some View {
        font(DSType.sectionHeader)
            .tracking(0.52)
            .textCase(.uppercase)
            .foregroundStyle(DSColor.textSecondary)
    }

    func dsMicroKickerStyle() -> some View {
        font(DSType.microKicker)
            .tracking(0.36)
            .textCase(.uppercase)
            .foregroundStyle(DSColor.textSecondary)
    }
}
