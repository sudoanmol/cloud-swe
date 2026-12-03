// Cloud SWE Design System — Index for Screen Workers
//
// Tokens (Catppuccin Latte light / Mocha dark, automatic via system appearance, >= 4.5:1 text contrast):
//   Colors.swift        — DSColor: backgrounds, surfaces, glass, text, icons, borders, accent, status, badges, syntax.
//   Typography.swift    — DSType: Dynamic Type scaled SF Pro, JetBrains Mono, Instrument Serif + .dsScreenTitleStyle/.dsBrandWordmarkStyle/.dsSectionHeaderStyle/.dsMicroKickerStyle.
//   Metrics.swift       — DSSpacing, DSRadius, DSSize: screen/dock margins, radii, row heights, 44pt tap targets.
//   DesignSystem.swift  — DesignSystem.registerFonts(), DSMotion (springs & reduced motion), DSPressButtonStyle.
//
// Components (plain values & closures only — no API model dependencies):
//   GlassChrome.swift   — .dsGlassSurface(), DSGlassCircleButton (back/close/more/compose/search/filter/copy), DSTitlePill.
//   Buttons.swift       — DSPrimaryButton (accent/inverted/destructiveTinted), DSSecondaryButton (filled/outlined/plain), DSFilterChip, DSDropdownChip.
//   StatusAndDiff.swift — DSStatusDot (DSStatusTone: running/needsYou/unread/done/failed/success/idle), DSDiffCountLabel (+412 -37), DSMetadataPill.
//   ChatRow.swift       — DSSectionHeader, DSChatStatusColumn, DSRepoLabel, DSRelativeTimeLabel, DSChatListRow.
//   ListRows.swift      — DSGroupedCard, DSSettingsBadgeTone, DSSettingsRow, DSActionRow, DSMenuRow.
//   HeadersAndCards.swift — DSSheetHeader (centered & titled-subtitle), DSBannerCard (neutral/compact/warning/error), DSDockedRequestCard, DSEmptyStateView.
//   CodeText.swift      — DSInlineCode, DSCodeBlock & DSCodeLine (space-only wrapping with hanging indent, never mid-word), DSCodeWrapper.
//   ComposerShell.swift — DSComposerShell (normal + voice listening modes, attachments, fixed bottom row), DSComposerBannerStrip, DSTodoStrip.

import CoreText
import Foundation
import SwiftUI

/// Entry point for design system setup. Call `DesignSystem.registerFonts()` once at app launch.
nonisolated enum DesignSystem {
    private static let bundledFontFiles: [String] = [
        "JetBrainsMono-Regular",
        "JetBrainsMono-Medium",
        "JetBrainsMono-SemiBold",
        "InstrumentSerif-Regular",
        "InstrumentSerif-Italic",
    ]

    private static let registerOnce: Void = {
        let bundle = Bundle.main
        for name in bundledFontFiles {
            guard let url = bundle.url(forResource: name, withExtension: "ttf")
                ?? bundle.url(forResource: name, withExtension: "ttf", subdirectory: "Fonts")
                ?? bundle.url(forResource: name, withExtension: "ttf", subdirectory: "DesignSystem/Fonts")
            else {
                continue
            }
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        }
    }()

    /// Registers JetBrains Mono and Instrument Serif for the process. Safe to call repeatedly.
    static func registerFonts() {
        _ = registerOnce
    }
}

/// Shared motion curves respecting Reduce Motion.
nonisolated enum DSMotion {
    /// Critically damped default UI spring (no overshoot).
    static let standard: Animation = .spring(response: 0.32, dampingFraction: 1.0)

    /// Snappy response for button presses and chip toggles.
    static let snappy: Animation = .spring(response: 0.22, dampingFraction: 1.0)

    /// Momentum spring for sheets and docked surfaces.
    static let sheet: Animation = .spring(response: 0.34, dampingFraction: 0.86)

    /// Returns a subtle opacity-friendly linear transition when Reduce Motion is enabled.
    static func adaptive(_ animation: Animation = standard, reduceMotion: Bool) -> Animation {
        reduceMotion ? .linear(duration: 0.12) : animation
    }
}

/// Tactile press feedback (0.97 scale on press) that degrades to a gentle opacity change under Reduce Motion.
struct DSPressButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let pressedScale: CGFloat

    init(pressedScale: CGFloat = 0.97) {
        self.pressedScale = pressedScale
    }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? pressedScale : 1.0)
            .opacity(configuration.isPressed ? (reduceMotion ? 0.72 : 0.92) : 1.0)
            .animation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion), value: configuration.isPressed)
    }
}
