import SwiftUI
import UIKit

/// Semantic colour tokens for Catppuccin Latte (light) and Mocha (dark), following system appearance.
/// This file is the only place colour literals appear in the iOS app.
nonisolated enum DSColor {
    // MARK: - Backgrounds and surfaces

    static let background = dynamic(latte: 0xEFF1F5, mocha: 0x1E1E2E)
    /// A card and a grouped list.
    static let surface = dynamic(latte: 0xFFFFFF, mocha: 0x2A2B3D)
    /// A sheet and a floating panel.
    static let surfaceElevated = dynamic(latte: 0xFFFFFF, latteAlpha: 0.96, mocha: 0x2A2B3D, mochaAlpha: 0.97)
    static let surfaceSubtle = dynamic(latte: 0xE6E9EF, mocha: 0x313244)
    static let surfaceMuted = dynamic(latte: 0xDCE0E8, mocha: 0x313244)
    /// A control inside the composer or a sheet's header. Translucent, so it reads on any surface.
    static let surfaceControl = dynamic(latte: 0x4C4F69, latteAlpha: 0.08, mocha: 0xCDD6F4, mochaAlpha: 0.08)
    static let invertedSurface = dynamic(latte: 0x4C4F69, mocha: 0xCDD6F4)
    /// Dims what is behind a modal.
    static let scrim = dynamic(latte: 0x4C4F69, latteAlpha: 0.22, mocha: 0x11111B, mochaAlpha: 0.55)

    /// In place of glass under Reduce Transparency.
    static let glassFill = dynamic(latte: 0xFFFFFF, latteAlpha: 0.92, mocha: 0x313244, mochaAlpha: 0.94)
    static let glassDockedFill = dynamic(latte: 0xFFFFFF, latteAlpha: 0.95, mocha: 0x2A2B3D, mochaAlpha: 0.96)
    /// The bright rim around the session panel.
    static let glassBorder = dynamic(latte: 0xFFFFFF, latteAlpha: 0.95, mocha: 0xCDD6F4, mochaAlpha: 0.10)
    static let shadow = dynamic(latte: 0x4C4F69, latteAlpha: 0.16, mocha: 0x000000, mochaAlpha: 0.35)

    // MARK: - Text

    static let textPrimary = dynamic(latte: 0x4C4F69, mocha: 0xCDD6F4)
    static let textSecondary = dynamic(latte: 0x5C5F77, mocha: 0xA6ADC8)
    static let textTertiary = dynamic(latte: 0x6C6F85, mocha: 0x9399B2)
    static let textPlaceholder = dynamic(latte: 0x7C7F93, mocha: 0x9399B2)
    static let textOnAccent = dynamic(latte: 0xFFFFFF, mocha: 0x1E1E2E)
    static let textOnInverted = dynamic(latte: 0xEFF1F5, mocha: 0x1E1E2E)
    /// The band `DSShimmer` sweeps over a live line of muted text: it lifts the text toward the background in Latte
    /// and toward white in Mocha.
    static let shimmerHighlight = dynamic(latte: 0xEFF1F5, mocha: 0xFFFFFF)

    // MARK: - Icons, borders and controls

    /// An icon that says less than the words beside it.
    static let iconMuted = dynamic(latte: 0x7C7F93, mocha: 0x9399B2)
    static let chevron = dynamic(latte: 0x8C8FA1, mocha: 0x7F849C)
    /// A sheet's drag indicator, and the bars of a silent voice wave.
    static let grabber = dynamic(latte: 0x9CA0B0, mocha: 0x6C7086)
    /// Between the rows of a list.
    static let separator = dynamic(latte: 0xDCE0E8, mocha: 0x313244)
    /// Between the rows of a card or panel. Translucent, so it reads on any surface.
    static let separatorSubtle = dynamic(latte: 0x4C4F69, latteAlpha: 0.10, mocha: 0xCDD6F4, mochaAlpha: 0.10)
    /// Around an outlined button.
    static let borderSubtle = dynamic(latte: 0x4C4F69, latteAlpha: 0.25, mocha: 0xCDD6F4, mochaAlpha: 0.25)
    /// A control that is off: the disabled send circle, an empty radio circle.
    static let controlTrack = dynamic(latte: 0xCCD0DA, mocha: 0x45475A)

    // MARK: - Accent

    static let accent = dynamic(latte: 0x8839EF, mocha: 0xCBA6F7)
    /// `accent` for text on `accentSoft`, dark enough for a contrast of 4.5:1.
    static let accentText = dynamic(latte: 0x7127D0, mocha: 0xCBA6F7)
    /// Behind what is selected or highlighted.
    static let accentSoft = dynamic(latte: 0x8839EF, latteAlpha: 0.12, mocha: 0xCBA6F7, mochaAlpha: 0.14)
    /// The halo around a running chat's dot and a focused field.
    static let accentRing = dynamic(latte: 0x8839EF, latteAlpha: 0.16, mocha: 0xCBA6F7, mochaAlpha: 0.16)

    // MARK: - Status

    /// For a dot or an icon. Text takes `statusNeedsYouText`, whose contrast is above 4.5:1.
    static let statusNeedsYou = dynamic(latte: 0xFE640B, mocha: 0xFAB387)
    static let statusNeedsYouText = dynamic(latte: 0xC2410C, mocha: 0xFAB387)
    static let statusNeedsYouSoft = dynamic(latte: 0xFE640B, latteAlpha: 0.10, mocha: 0xFAB387, mochaAlpha: 0.14)
    static let statusNeedsYouBorder = dynamic(latte: 0xFE640B, latteAlpha: 0.20, mocha: 0xFAB387, mochaAlpha: 0.25)
    static let statusUnread = dynamic(latte: 0x1E66F5, mocha: 0x89B4FA)
    /// The dot of a chat that is done, stopped or asleep.
    static let statusIdle = dynamic(latte: 0x9CA0B0, mocha: 0x6C7086)
    /// For a dot or an icon. Text takes `statusSuccessText`, whose contrast is above 4.5:1.
    static let statusSuccess = dynamic(latte: 0x40A02B, mocha: 0xA6E3A1)
    static let statusSuccessText = dynamic(latte: 0x2F7A1F, mocha: 0xA6E3A1)
    static let statusSuccessSoft = dynamic(latte: 0x40A02B, latteAlpha: 0.13, mocha: 0xA6E3A1, mochaAlpha: 0.13)
    static let statusError = dynamic(latte: 0xD20F39, mocha: 0xF38BA8)
    static let statusErrorSoft = dynamic(latte: 0xD20F39, latteAlpha: 0.10, mocha: 0xF38BA8, mochaAlpha: 0.15)
    static let link = dynamic(latte: 0x1E66F5, mocha: 0x89B4FA)

    // MARK: - The badges behind Settings' icons, and the avatar

    static let badgeKey = dynamic(latte: 0x8839EF, mocha: 0xCBA6F7)
    static let badgeModel = dynamic(latte: 0xEA76CB, mocha: 0xF5C2E7)
    static let badgeRepo = dynamic(latte: 0x4C4F69, mocha: 0xBAC2DE)
    static let badgeEnvironment = dynamic(latte: 0x179299, mocha: 0x94E2D5)
    static let badgeAppearance = dynamic(latte: 0xDF8E1D, mocha: 0xF9E2AF)
    static let badgeIconForeground = dynamic(latte: 0xFFFFFF, mocha: 0x1E1E2E)

    private static func dynamic(
        latte: UInt32, latteAlpha: CGFloat = 1, mocha: UInt32, mochaAlpha: CGFloat = 1
    ) -> Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? hex(mocha, mochaAlpha) : hex(latte, latteAlpha) })
    }

    private static func hex(_ value: UInt32, _ alpha: CGFloat) -> UIColor {
        func channel(_ shift: UInt32) -> CGFloat { CGFloat((value >> shift) & 0xFF) / 255 }
        return UIColor(red: channel(16), green: channel(8), blue: channel(0), alpha: alpha)
    }
}
