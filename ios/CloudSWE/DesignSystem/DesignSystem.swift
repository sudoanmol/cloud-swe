import SwiftUI
import UIKit

nonisolated enum DesignSystem {
    /// The font files iOS loads at launch (`UIAppFonts` in Info.plist). Each family's OFL licence sits beside it in
    /// `Fonts`.
    static let fontFiles = Bundle.main.object(forInfoDictionaryKey: "UIAppFonts") as? [String] ?? []

    /// Sets Allo on the UIKit chrome SwiftUI draws for us, once at launch: navigation bar titles (`bodyStrong` inline,
    /// `screenTitle` large) and tab bar labels (`badge`).
    @MainActor static func styleSystemChrome() {
        let bar = UINavigationBar.appearance()
        bar.titleTextAttributes = [.font: DSType.uiFont(.alloSemibold, size: 17, scaledFor: .headline)]
        bar.largeTitleTextAttributes = [.font: DSType.uiFont(.alloBold, size: 34, scaledFor: .largeTitle)]
        let tabLabel: [NSAttributedString.Key: Any] = [.font: DSType.uiFont(.alloSemibold, size: 11)]
        UITabBarItem.appearance().setTitleTextAttributes(tabLabel, for: .normal)
        UITabBarItem.appearance().setTitleTextAttributes(tabLabel, for: .selected)
    }
}

nonisolated enum DSMotion {
    static let standard: Animation = .spring(response: 0.32, dampingFraction: 1.0)
    /// Button presses and chip toggles.
    static let snappy: Animation = .spring(response: 0.22, dampingFraction: 1.0)
    /// Sheets and docked surfaces.
    static let sheet: Animation = .spring(response: 0.34, dampingFraction: 0.86)

    static func adaptive(_ animation: Animation = standard, reduceMotion: Bool) -> Animation {
        reduceMotion ? .linear(duration: 0.12) : animation
    }
}

/// Press feedback: the control shrinks a little while touched, and only dims under Reduce Motion. The bigger the
/// surface, the less it shrinks. A bare icon or word with no surface of its own takes `.plain` instead.
struct DSPressButtonStyle: ButtonStyle {
    enum Kind: CGFloat {
        /// A pill, a chip or a full-width button.
        case button = 0.97
        /// A row, or a bar as wide as the screen.
        case row = 0.99
        /// A round icon button.
        case icon = 0.94
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let kind: Kind

    init(_ kind: Kind = .button) {
        self.kind = kind
    }

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? kind.rawValue : 1.0)
            .opacity(configuration.isPressed ? (reduceMotion ? 0.72 : 0.92) : 1.0)
            .animation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion), value: configuration.isPressed)
    }
}
