import CoreFoundation
import SwiftUI

/// Spacing constants repeated across the design board.
nonisolated enum DSSpacing {
    static let xxs: CGFloat = 4
    static let xs: CGFloat = 6
    static let sm: CGFloat = 8
    static let ms: CGFloat = 10
    static let md: CGFloat = 12
    static let ml: CGFloat = 14
    static let lg: CGFloat = 16
    static let xl: CGFloat = 20
    static let xxl: CGFloat = 24

    /// Standard horizontal inset for nav bars, grouped cards, and inbox cards.
    static let screenMargin: CGFloat = 16

    /// Horizontal inset for large titles, chat transcript, and chat row trailing edge.
    static let contentMargin: CGFloat = 20

    /// Outer inset for floating composer, docked request cards, and diff/file cards.
    static let dockMargin: CGFloat = 12

    /// Vertical spacing between grouped sections.
    static let sectionGap: CGFloat = 24

    /// Leading inset aligning chat section headers and inset dividers with row titles (16 + 16 + 12).
    static let chatSectionIndent: CGFloat = 44
}

/// Corner radius constants taken directly from the board markup.
nonisolated enum DSRadius {
    static let xs: CGFloat = 6
    /// Settings 30x30 icon badge.
    static let badge: CGFloat = 9
    /// Inbox 36x36 icon badge and compact offline banner.
    static let md: CGFloat = 12
    /// Running command pill, attachment thumbnail, and secret input field.
    static let control: CGFloat = 14
    /// Filter chips, banner cards, option rows, and segmented control track.
    static let lg: CGFloat = 16
    /// Warning banners, diff cards, file cards, and dropdown chips.
    static let xl: CGFloat = 18
    /// User message bubbles and docked composer strips.
    static let bubble: CGFloat = 20
    /// Grouped cards, inbox cards, and 44pt circle buttons.
    static let card: CGFloat = 22
    /// Floating action menu container.
    static let menu: CGFloat = 24
    /// Floating composer shell, docked request cards, and 56pt full-width buttons.
    static let composer: CGFloat = 28
    /// Session pull-down panel.
    static let panel: CGFloat = 30
    /// Modal bottom sheets.
    static let sheet: CGFloat = 38
}

/// Control sizes, row heights, and icon dimensions repeated on the board.
nonisolated enum DSSize {
    /// Minimum interactive touch target (HIG & board rule).
    static let minTapTarget: CGFloat = 44

    /// Glass circle buttons (back, close, more, compose, filter, copy) and composer icon buttons.
    static let circleButton: CGFloat = 44

    /// Floating chat title pill minimum height.
    static let titlePillHeight: CGFloat = 44

    /// Filter chip visual height (wrapped in a 44pt hit region).
    static let chipHeight: CGFloat = 32

    /// Dropdown/metadata chip visual height (wrapped in a 44pt hit region).
    static let dropdownChipHeight: CGFloat = 36

    /// Full-width primary button height (Sign in, Save key).
    static let primaryButtonLarge: CGFloat = 56

    /// Standard primary pill CTA height (Next, Save secret, New chat, Try again).
    static let primaryButtonRegular: CGFloat = 44

    /// Compact inline card button visual height (Enter secret, Decline, Try again).
    static let primaryButtonCompact: CGFloat = 36

    /// Grouped settings row minimum height.
    static let settingsRowHeight: CGFloat = 56

    /// Session panel and environment row minimum height.
    static let panelRowHeight: CGFloat = 52

    /// Menu action row minimum height.
    static let menuRowHeight: CGFloat = 48

    /// Settings row leading coloured icon badge size.
    static let settingsBadge: CGFloat = 30

    /// Inbox card leading tinted icon badge size.
    static let cardBadge: CGFloat = 36

    /// Update/work-log leading circle icon badge size.
    static let rowIconCircle: CGFloat = 32

    /// Status dot sizes: small (title pill), medium (unread / bg command / banner), large (active chat row).
    static let statusDotSmall: CGFloat = 6
    static let statusDotMedium: CGFloat = 8
    static let statusDotLarge: CGFloat = 10

    /// Leading status column width on chat list rows.
    static let statusDotSlot: CGFloat = 16

    /// Sheet drag indicator dimensions.
    static let grabberWidth: CGFloat = 36
    static let grabberHeight: CGFloat = 5

    /// Standard hairline divider thickness.
    static let hairline: CGFloat = 1
}
