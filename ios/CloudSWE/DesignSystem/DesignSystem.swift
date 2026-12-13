// Cloud SWE Design System — Index for Screen Workers
//
// Tokens (Catppuccin Latte light / Mocha dark, automatic via system appearance, >= 4.5:1 text contrast):
//   Colors.swift        — DSColor: backgrounds, surfaces, glass, text, icons, borders, accent, status, badges, syntax.
//   Typography.swift    — DSType: Dynamic Type scaled Allo (all text) and OpenMono (code only) + .dsScreenTitleStyle/.dsWordmarkStyle/.dsSectionHeaderStyle.
//   Metrics.swift       — DSSpacing, DSRadius, DSSize: screen/dock margins, radii, row heights, 44pt tap targets.
//   DesignSystem.swift  — DesignSystem.registerFonts(), .styleSystemChrome(), DSMotion (springs & reduced motion), DSPressButtonStyle.
//
// Components (plain values & closures only — no API model dependencies):
//   GlassChrome.swift   — .dsGlassSurface(), DSGlassCircleButton (back/close/more/compose/search/filter/copy), DSTitlePill.
//   Buttons.swift       — DSPrimaryButton (accent/inverted/destructiveTinted), DSSecondaryButton (filled/outlined/plain), DSFilterChip, DSDropdownChip.
//   StatusAndDiff.swift — DSStatusDot (DSStatusTone: running/needsYou/unread/done/failed/success/idle), DSDiffCountLabel (+412 -37), DSMetadataPill.
//   ChatRow.swift       — DSSectionHeader, DSChatStatusColumn, DSRepoLabel, DSRelativeTimeLabel, DSChatListRow.
//   ListRows.swift      — DSGroupedCard, DSSettingsBadgeTone, DSSettingsRow, DSActionRow, DSMenuRow.
//   HeadersAndCards.swift — DSSheetHeader (centered & titled-subtitle), DSBannerCard (neutral/compact/warning/error), DSDockedRequestCard, DSEmptyStateView.
//   CodeText.swift      — DSInlineCode, DSCodeBlock & DSCodeLine (space-only wrapping with hanging indent, never mid-word), DSCodeWrapper.
//   Shimmer.swift       — .dsShimmer(): the highlight that sweeps across a live line of text, still under Reduce Motion.
//   ComposerShell.swift — DSComposerShell (normal + voice listening modes, attachments, fixed bottom row), DSComposerBannerStrip, DSTodoStrip.

import CoreText
import Foundation
import SwiftUI
import UIKit

/// Entry point for design system setup. Call `DesignSystem.registerFonts()` and `styleSystemChrome()` once at app
/// launch, and put `.dsDefaultFont()` on the root view.
nonisolated enum DesignSystem {
    /// Every font file in `DesignSystem/Fonts`, by file name. Each family's OFL licence sits beside it.
    static let bundledFontFiles: [(name: String, ext: String)] = [
        ("Allo-Regular", "otf"),
        ("Allo-SemiBold", "otf"),
        ("Allo-Bold", "otf"),
        ("OpenMono-Regular", "ttf"),
        ("OpenMono-SemiBold", "ttf"),
    ]

    private static let registerOnce: Void = {
        let bundle = Bundle.main
        for (name, ext) in bundledFontFiles {
            guard let url = bundle.url(forResource: name, withExtension: ext)
                ?? bundle.url(forResource: name, withExtension: ext, subdirectory: "Fonts")
                ?? bundle.url(forResource: name, withExtension: ext, subdirectory: "DesignSystem/Fonts")
            else {
                continue
            }
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        }
    }()

    /// Registers Allo and OpenMono for the process. Safe to call repeatedly.
    static func registerFonts() {
        _ = registerOnce
    }

    /// Sets Allo on the UIKit chrome SwiftUI draws for us: navigation bar titles and tab bar labels. Sizes are the
    /// type scale's (`bodyStrong` for an inline title, `screenTitle` for a large one, `badge` for a tab label), scaled
    /// once at launch.
    @MainActor static func styleSystemChrome() {
        registerFonts()
        let bar = UINavigationBar.appearance()
        bar.titleTextAttributes = [.font: DSType.scaledAlloUIFont(.semibold, baseSize: 17, textStyle: .headline)]
        bar.largeTitleTextAttributes = [.font: DSType.scaledAlloUIFont(.bold, baseSize: 34, textStyle: .largeTitle)]
        let tabLabel: [NSAttributedString.Key: Any] = [.font: DSType.alloUIFont(.semibold, size: 11)]
        UITabBarItem.appearance().setTitleTextAttributes(tabLabel, for: .normal)
        UITabBarItem.appearance().setTitleTextAttributes(tabLabel, for: .selected)
    }
}

extension View {
    /// Allo for any text in this view that sets no font of its own, as SwiftUI's default `.body` would.
    func dsDefaultFont() -> some View {
        font(DSType.body)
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

    /// The voice wave's slide to its next bar: even, and as long as one bar's worth of sound.
    static let wave: Animation = .linear(duration: 0.09)

    /// Returns a subtle opacity-friendly linear transition when Reduce Motion is enabled.
    static func adaptive(_ animation: Animation = standard, reduceMotion: Bool) -> Animation {
        reduceMotion ? .linear(duration: 0.12) : animation
    }
}

/// Press feedback: the control shrinks a little while touched, and only dims under Reduce Motion.
struct DSPressButtonStyle: ButtonStyle {
    /// What is pressed. Each kind answers a touch the same way on every screen: the bigger the surface, the less it
    /// shrinks. A bare icon or word with no surface of its own takes `.plain` instead.
    enum Kind {
        /// A pill, a chip or a full-width button.
        case button
        /// A row, or a bar as wide as the screen.
        case row
        /// A round icon button.
        case icon

        var pressedScale: CGFloat {
            switch self {
            case .button: 0.97
            case .row: 0.99
            case .icon: 0.94
            }
        }
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let pressedScale: CGFloat

    init(_ kind: Kind = .button) {
        pressedScale = kind.pressedScale
    }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? pressedScale : 1.0)
            .opacity(configuration.isPressed ? (reduceMotion ? 0.72 : 0.92) : 1.0)
            .animation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion), value: configuration.isPressed)
    }
}
