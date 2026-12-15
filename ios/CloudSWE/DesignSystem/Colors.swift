import SwiftUI
import UIKit

/// Semantic colour tokens for Catppuccin Latte (light) and Mocha (dark), following system appearance.
/// This file is the only place colour literals appear in the iOS app.
nonisolated enum DSColor {
    // MARK: - Backgrounds & Surfaces

    /// Main screen canvas (#EFF1F5 Latte / #1E1E2E Mocha).
    static let background = dynamic(latte: 0xEFF1F5, mocha: 0x1E1E2E)

    /// Primary card and grouped-list surface (#FFFFFF / #2A2B3D).
    static let surface = dynamic(latte: 0xFFFFFF, mocha: 0x2A2B3D)

    /// Sheet and floating panel surface (#FFFFFF 96% / #2A2B3D 97%).
    static let surfaceElevated = dynamic(latte: 0xFFFFFF, latteAlpha: 0.96, mocha: 0x2A2B3D, mochaAlpha: 0.97)

    /// Subtle filled pill, banner, and chip surface (#E6E9EF / #313244).
    static let surfaceSubtle = dynamic(latte: 0xE6E9EF, mocha: 0x313244)

    /// User message bubble, segmented track, and muted chip surface (#DCE0E8 / #313244).
    static let surfaceMuted = dynamic(latte: 0xDCE0E8, mocha: 0x313244)

    /// Translucent control fill inside composer, sheet headers, and offline banner (#4C4F69 8% / #CDD6F4 8%).
    static let surfaceControl = dynamic(latte: 0x4C4F69, latteAlpha: 0.08, mocha: 0xCDD6F4, mochaAlpha: 0.08)

    /// High-contrast inverted surface (selected filter chip, Sign in primary button) (#4C4F69 / #CDD6F4).
    static let invertedSurface = dynamic(latte: 0x4C4F69, mocha: 0xCDD6F4)

    /// Dimmed modal backdrop scrim (#4C4F69 22% / #11111B 55%).
    static let scrim = dynamic(latte: 0x4C4F69, latteAlpha: 0.22, mocha: 0x11111B, mochaAlpha: 0.55)

    /// Fallback fill for floating glass buttons and title pills when Reduce Transparency is on.
    static let glassFill = dynamic(latte: 0xFFFFFF, latteAlpha: 0.92, mocha: 0x313244, mochaAlpha: 0.94)

    /// Fallback fill for docked cards and composer when Reduce Transparency is on.
    static let glassDockedFill = dynamic(latte: 0xFFFFFF, latteAlpha: 0.95, mocha: 0x2A2B3D, mochaAlpha: 0.96)

    /// Subtle specular rim around floating glass chrome (#FFFFFF 95% / #CDD6F4 10%).
    static let glassBorder = dynamic(latte: 0xFFFFFF, latteAlpha: 0.95, mocha: 0xCDD6F4, mochaAlpha: 0.10)

    /// Ambient drop shadow for floating chrome (#4C4F69 16% / #000000 35%).
    static let shadow = dynamic(latte: 0x4C4F69, latteAlpha: 0.16, mocha: 0x000000, mochaAlpha: 0.35)

    // MARK: - Text

    /// Primary body and headline text (#4C4F69 / #CDD6F4).
    static let textPrimary = dynamic(latte: 0x4C4F69, mocha: 0xCDD6F4)

    /// Secondary labels, previews, timestamps, and section headers (#5C5F77 / #A6ADC8).
    static let textSecondary = dynamic(latte: 0x5C5F77, mocha: 0xA6ADC8)

    /// Subdued metadata and helper copy (#6C6F85 / #9399B2).
    static let textTertiary = dynamic(latte: 0x6C6F85, mocha: 0x9399B2)

    /// Input placeholder text (#7C7F93 / #9399B2).
    static let textPlaceholder = dynamic(latte: 0x7C7F93, mocha: 0x9399B2)

    /// Foreground on `accent` fills (#FFFFFF / #1E1E2E).
    static let textOnAccent = dynamic(latte: 0xFFFFFF, mocha: 0x1E1E2E)

    /// Foreground on `invertedSurface` fills (#EFF1F5 / #1E1E2E).
    static let textOnInverted = dynamic(latte: 0xEFF1F5, mocha: 0x1E1E2E)

    /// The band `DSShimmer` sweeps over a live line of muted text: it lifts the text toward the background in Latte
    /// and toward white in Mocha (#EFF1F5 / #FFFFFF).
    static let shimmerHighlight = dynamic(latte: 0xEFF1F5, mocha: 0xFFFFFF)

    // MARK: - Icons, Borders & Controls

    /// Non-text icons in tool rows, search fields, and empty states (#7C7F93 / #9399B2).
    static let iconMuted = dynamic(latte: 0x7C7F93, mocha: 0x9399B2)

    /// Disclosure chevrons (#8C8FA1 / #7F849C).
    static let chevron = dynamic(latte: 0x8C8FA1, mocha: 0x7F849C)

    /// Sheet drag indicators and inactive audio wave bars (#9CA0B0 / #6C7086).
    static let grabber = dynamic(latte: 0x9CA0B0, mocha: 0x6C7086)

    /// Inset hairline dividers between list rows (#DCE0E8 / #313244).
    static let separator = dynamic(latte: 0xDCE0E8, mocha: 0x313244)

    /// Subtle translucent divider inside cards and panels (#4C4F69 10% / #CDD6F4 10%).
    static let separatorSubtle = dynamic(latte: 0x4C4F69, latteAlpha: 0.10, mocha: 0xCDD6F4, mochaAlpha: 0.10)

    /// Outlined secondary buttons and dashed host-add chips (#4C4F69 25% / #CDD6F4 25%).
    static let borderSubtle = dynamic(latte: 0x4C4F69, latteAlpha: 0.25, mocha: 0xCDD6F4, mochaAlpha: 0.25)

    /// Disabled send circle, spinner track, and unselected radio stroke (#CCD0DA / #45475A).
    static let controlTrack = dynamic(latte: 0xCCD0DA, mocha: 0x45475A)

    // MARK: - Accent

    /// Primary interactive accent (#8839EF / #CBA6F7).
    static let accent = dynamic(latte: 0x8839EF, mocha: 0xCBA6F7)

    /// Darker accent text for tinted pills so contrast stays above 4.5:1 (#7127D0 / #CBA6F7).
    static let accentText = dynamic(latte: 0x7127D0, mocha: 0xCBA6F7)

    /// Soft accent fill for selected option cards, highlighted file rows, and icon badges (#8839EF 12% / #CBA6F7 14%).
    static let accentSoft = dynamic(latte: 0x8839EF, latteAlpha: 0.12, mocha: 0xCBA6F7, mochaAlpha: 0.14)

    /// Halo ring around running status dots and focused input fields (#8839EF 16% / #CBA6F7 16%).
    static let accentRing = dynamic(latte: 0x8839EF, latteAlpha: 0.16, mocha: 0xCBA6F7, mochaAlpha: 0.16)

    // MARK: - Status & Semantic

    /// Running / working indicator (#8839EF / #CBA6F7).
    static let statusRunning = accent

    /// Needs-you / warning dot, icon, and tab badge fill (#FE640B / #FAB387).
    static let statusNeedsYou = dynamic(latte: 0xFE640B, mocha: 0xFAB387)

    /// Needs-you / warning text colour passing 4.5:1 on light and dark (#C2410C / #FAB387).
    static let statusNeedsYouText = dynamic(latte: 0xC2410C, mocha: 0xFAB387)

    /// Soft warning tint for retry banners and inbox badges (#FE640B 10% / #FAB387 14%).
    static let statusNeedsYouSoft = dynamic(latte: 0xFE640B, latteAlpha: 0.10, mocha: 0xFAB387, mochaAlpha: 0.14)

    /// Warning banner border (#FE640B 20% / #FAB387 25%).
    static let statusNeedsYouBorder = dynamic(latte: 0xFE640B, latteAlpha: 0.20, mocha: 0xFAB387, mochaAlpha: 0.25)

    /// Unread chat dot and informational icon (#1E66F5 / #89B4FA).
    static let statusUnread = dynamic(latte: 0x1E66F5, mocha: 0x89B4FA)

    /// Done, stopped, or asleep status dot (#9CA0B0 / #6C7086).
    static let statusIdle = dynamic(latte: 0x9CA0B0, mocha: 0x6C7086)

    /// Success dot and icon stroke (#40A02B / #A6E3A1).
    static let statusSuccess = dynamic(latte: 0x40A02B, mocha: 0xA6E3A1)

    /// Success text and diff addition count passing 4.5:1 (#2F7A1F / #A6E3A1).
    static let statusSuccessText = dynamic(latte: 0x2F7A1F, mocha: 0xA6E3A1)

    /// Diff added-line tint and exit-0 badge fill (#40A02B 13% / #A6E3A1 13%).
    static let statusSuccessSoft = dynamic(latte: 0x40A02B, latteAlpha: 0.13, mocha: 0xA6E3A1, mochaAlpha: 0.13)

    /// Failure dot, destructive label, and diff removal count (#D20F39 / #F38BA8).
    static let statusError = dynamic(latte: 0xD20F39, mocha: 0xF38BA8)

    /// Diff removed-line tint, error icon circle, and stop pill fill (#D20F39 10% / #F38BA8 15%).
    static let statusErrorSoft = dynamic(latte: 0xD20F39, latteAlpha: 0.10, mocha: 0xF38BA8, mochaAlpha: 0.15)

    /// Tappable inline file, pull request, and external links (#1E66F5 / #89B4FA).
    static let link = dynamic(latte: 0x1E66F5, mocha: 0x89B4FA)

    // MARK: - Settings Icon Badges & Avatar

    static let badgeKey = dynamic(latte: 0x8839EF, mocha: 0xCBA6F7)
    static let badgeModel = dynamic(latte: 0xEA76CB, mocha: 0xF5C2E7)
    static let badgeRepo = dynamic(latte: 0x4C4F69, mocha: 0xBAC2DE)
    static let badgeEnvironment = dynamic(latte: 0x179299, mocha: 0x94E2D5)
    static let badgeAppearance = dynamic(latte: 0xDF8E1D, mocha: 0xF9E2AF)
    static let badgeIconForeground = dynamic(latte: 0xFFFFFF, mocha: 0x1E1E2E)

    // MARK: - Syntax Highlighting

    static let syntaxKeyword = accent
    static let syntaxString = statusSuccessText
    static let syntaxNumber = statusNeedsYouText
    static let syntaxFunction = link

    // MARK: - Helper

    private static func dynamic(
        latte: UInt32,
        latteAlpha: CGFloat = 1.0,
        mocha: UInt32,
        mochaAlpha: CGFloat = 1.0
    ) -> Color {
        Color(
            uiColor: UIColor { traits in
                if traits.userInterfaceStyle == .dark {
                    return uiColor(hex: mocha, alpha: mochaAlpha)
                }
                return uiColor(hex: latte, alpha: latteAlpha)
            }
        )
    }

    private static func uiColor(hex: UInt32, alpha: CGFloat) -> UIColor {
        let red = CGFloat((hex >> 16) & 0xFF) / 255.0
        let green = CGFloat((hex >> 8) & 0xFF) / 255.0
        let blue = CGFloat(hex & 0xFF) / 255.0
        return UIColor(red: red, green: green, blue: blue, alpha: alpha)
    }
}
