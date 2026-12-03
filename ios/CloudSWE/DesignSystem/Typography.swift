import SwiftUI
import UIKit

/// Dynamic Type-scaled typography tokens matching the board's exact scale.
/// System SF Pro for prose/UI, JetBrains Mono for code/paths/commands, Instrument Serif for the Sign in wordmark.
nonisolated enum DSType {
    // MARK: - Brand & Display

    /// Sign in screen wordmark: Instrument Serif Italic 56pt.
    static var brandWordmark: Font {
        DesignSystem.registerFonts()
        return .custom("InstrumentSerif-Italic", size: 56, relativeTo: .largeTitle)
    }

    /// Top-level screen title ("Chats", "Inbox", "Settings", "Search"): 34pt bold (`.largeTitle`).
    static let screenTitle: Font = .system(.largeTitle, weight: .bold)

    /// Docked request card headline and Work Log sheet title: 20pt bold (`.title3`).
    static let cardTitle: Font = .system(.title3, weight: .bold)

    /// Empty state headline ("No chats yet", "Nothing needs you"): 20pt semibold (`.title3`).
    static let emptyTitle: Font = .system(.title3, weight: .semibold)

    /// Sign in tagline and New Chat composer body: 19pt regular, scaled relative to `.title3`.
    static var leadBody: Font { scaledSystem(size: 19, weight: .regular, relativeTo: .title3) }

    // MARK: - Rows & Body

    /// Settings rows, Menu rows, Session panel rows, and composer input: 17pt regular (`.body`).
    static let rowTitle: Font = .system(.body, weight: .regular)

    /// Read chat row title and destructive button rows: 17pt medium (`.body`).
    static let rowTitleMedium: Font = .system(.body, weight: .medium)

    /// Unread/active chat row title, nav/sheet titles, and full-width primary buttons: 17pt semibold (`.headline`).
    static let rowTitleSemibold: Font = .system(.body, weight: .semibold)

    /// Chat message prose (user bubble and assistant reply): 16pt regular (`.callout`).
    static let body: Font = .system(.callout, weight: .regular)

    /// Answered question text and add-item accent rows: 16pt medium (`.callout`).
    static let bodyMedium: Font = .system(.callout, weight: .medium)

    /// Inbox card title, option row title, and regular pill CTAs: 16pt semibold (`.callout`).
    static let bodySemibold: Font = .system(.callout, weight: .semibold)

    /// Chat row preview, empty-state copy, and tool verb: 15pt regular (`.subheadline`).
    static let subheadline: Font = .system(.subheadline, weight: .regular)

    /// Status subtitle ("Needs you · 2 requests"), to-do strip, segmented control: 15pt medium (`.subheadline`).
    static let subheadlineMedium: Font = .system(.subheadline, weight: .medium)

    /// Title pill heading, compact pill buttons, and retry banner title: 15pt semibold (`.subheadline`).
    static let subheadlineSemibold: Font = .system(.subheadline, weight: .semibold)

    // MARK: - Captions & Kickers

    /// Relative timestamps, inbox subtitle, and option descriptions: 14pt regular, scaled relative to `.subheadline`.
    static var caption: Font { scaledSystem(size: 14, weight: .regular, relativeTo: .subheadline) }

    /// Unselected filter chip, metadata chip, and working timer: 14pt medium, scaled relative to `.subheadline`.
    static var captionMedium: Font { scaledSystem(size: 14, weight: .medium, relativeTo: .subheadline) }

    /// Selected filter chip, chip badge count, and model chip name: 14pt semibold, scaled relative to `.subheadline`.
    static var captionSemibold: Font { scaledSystem(size: 14, weight: .semibold, relativeTo: .subheadline) }

    /// Uppercase section header ("ACTIVE", "TODAY", "MODEL"): 13pt semibold (`.footnote`).
    static let sectionHeader: Font = .system(.footnote, weight: .semibold)

    /// Banner descriptions, footnotes, and secondary timestamps: 13pt regular (`.footnote`).
    static let footnote: Font = .system(.footnote, weight: .regular)

    /// Running command elapsed time and panel subtitle: 13pt medium (`.footnote`).
    static let footnoteMedium: Font = .system(.footnote, weight: .medium)

    /// Request kicker ("Secret request", "Fake clock"), pager ("1 of 2"), and exit badges: 13pt semibold (`.footnote`).
    static let footnoteSemibold: Font = .system(.footnote, weight: .semibold)

    /// Title pill status line ("Running · cloud-swe"): 12pt medium (`.caption`).
    static let micro: Font = .system(.caption, weight: .medium)

    /// Uppercase strip kicker ("LANDS AT THE NEXT STEP"): 12pt semibold (`.caption`).
    static let microKicker: Font = .system(.caption, weight: .semibold)

    /// Tab bar notification badge count: 11pt bold (`.caption2`).
    static let badge: Font = .system(.caption2, weight: .bold)

    // MARK: - Monospace (JetBrains Mono)

    /// Secret name heading on Secret request card: 19pt semibold mono.
    static var monoTitle: Font { monoFont("JetBrainsMono-SemiBold", size: 19, relativeTo: .title3) }

    /// Command headline (`$ pnpm ...`) in Command output sheet: 16pt medium mono.
    static var monoCommandLarge: Font { monoFont("JetBrainsMono-Medium", size: 16, relativeTo: .callout) }

    /// Background command title row: 15pt medium mono.
    static var monoRow: Font { monoFont("JetBrainsMono-Medium", size: 15, relativeTo: .subheadline) }

    /// Inline code, file names, settings values, and environment variables: 14pt regular mono.
    static var monoBody: Font { monoFont("JetBrainsMono-Regular", size: 14, relativeTo: .subheadline) }

    /// Work log command row: 14pt medium mono.
    static var monoBodyMedium: Font { monoFont("JetBrainsMono-Medium", size: 14, relativeTo: .subheadline) }

    /// File viewer header file name: 14pt semibold mono.
    static var monoBodySemibold: Font { monoFont("JetBrainsMono-SemiBold", size: 14, relativeTo: .subheadline) }

    /// Running command pill, diff counts, branch chips, and voice timer: 13pt regular mono.
    static var monoCode: Font { monoFont("JetBrainsMono-Regular", size: 13, relativeTo: .footnote) }

    /// Diff file card path header: 13pt medium mono.
    static var monoCodeMedium: Font { monoFont("JetBrainsMono-Medium", size: 13, relativeTo: .footnote) }

    /// Chat row repository label, code block lines, and command output: 12pt regular mono.
    static var monoSmall: Font { monoFont("JetBrainsMono-Regular", size: 12, relativeTo: .caption) }

    /// Modified file status letter ("M"): 12pt semibold mono.
    static var monoSmallSemibold: Font { monoFont("JetBrainsMono-SemiBold", size: 12, relativeTo: .caption) }

    /// Diff/file gutter line numbers and file header directory path: 11pt regular mono.
    static var monoLineNumber: Font { monoFont("JetBrainsMono-Regular", size: 11, relativeTo: .caption2) }

    // MARK: - UIFont Bridge (for monospace layout measurement)

    /// Returns a Dynamic Type-scaled UIFont for JetBrains Mono at the given base point size.
    static func scaledMonoUIFont(
        name: String = "JetBrainsMono-Regular",
        baseSize: CGFloat,
        textStyle: UIFont.TextStyle = .caption1,
        traitCollection: UITraitCollection? = nil
    ) -> UIFont {
        DesignSystem.registerFonts()
        let base = UIFont(name: name, size: baseSize) ?? .monospacedSystemFont(ofSize: baseSize, weight: .regular)
        let metrics = UIFontMetrics(forTextStyle: textStyle)
        if let traitCollection {
            return metrics.scaledFont(for: base, compatibleWith: traitCollection)
        }
        return metrics.scaledFont(for: base)
    }

    // MARK: - Helpers

    private static func monoFont(_ name: String, size: CGFloat, relativeTo style: Font.TextStyle) -> Font {
        DesignSystem.registerFonts()
        return .custom(name, size: size, relativeTo: style)
    }

    private static func scaledSystem(size: CGFloat, weight: Font.Weight, relativeTo style: UIFont.TextStyle) -> Font {
        let scaledSize = UIFontMetrics(forTextStyle: style).scaledValue(for: size)
        return .system(size: scaledSize, weight: weight)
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
