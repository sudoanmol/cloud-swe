import CoreFoundation
import SwiftUI

/// The app's whole spacing scale: a 4-point grid. Every `.padding(` and `spacing:` takes one of these, or `0`;
/// `DesignTokenUseTests` fails on a raw number.
///
/// Pick a step by what the gap separates:
///
/// | The gap is between                                                        | Step       |
/// | ------------------------------------------------------------------------- | ---------- |
/// | A title and the line under it                                             | `lineGap`  |
/// | Two parts of one label (a name and its count), a chip's text and its edge | `xs`       |
/// | An icon and its label, two chips, two buttons, the steps of one answer    | `sm`       |
/// | A row's icon and its title, a row's text and its top edge, two cards      | `md`       |
/// | A card's edge and its content, two blocks inside a card or sheet          | `lg`       |
/// | A sheet's header and its content                                          | `xl`       |
/// | Two sections                                                              | `xxl`      |
/// | A screen's title block and what follows, the foot of a scrolling screen   | `xxxl`     |
///
/// An indent that lines text up under a row's title is a sum, such as `DSSize.rowIcon + DSSpacing.md`, never a number
/// of its own.
nonisolated enum DSSpacing {
    /// Between a title and the line under it. The one step off the grid, because 4 pulls a pair apart.
    static let lineGap: CGFloat = 2
    static let xs: CGFloat = 4
    static let sm: CGFloat = 8
    static let md: CGFloat = 12
    static let lg: CGFloat = 16
    static let xl: CGFloat = 20
    static let xxl: CGFloat = 24
    static let xxxl: CGFloat = 32

    /// The one left and right edge of every screen and sheet: tab titles, chips, section headers, cards and rows all
    /// start here, so they line up from tab to tab. The system puts a tab's large title at the same 16.
    static let screenMargin: CGFloat = 16

    /// The edge of what floats over content: the composer, a docked request card, and the file and diff cards.
    static let dockMargin: CGFloat = 12

    /// Between two sections of a screen.
    static let sectionGap: CGFloat = 24

    /// How far an empty, loading or failed state sits below a screen's header, and how far a centred one is lifted
    /// above the middle.
    static let emptyStateTop: CGFloat = 96

    /// Where a chat row's title starts, past the status dot's column (16 + 16 + 12). The row's separator starts here
    /// too.
    static let chatTitleIndent: CGFloat = 44
}

/// The app's corner radii, by what the shape is. A capsule needs none of these.
nonisolated enum DSRadius {
    /// A row's icon badge and a checkbox.
    static let icon: CGFloat = 8
    /// A text field, a thumbnail, a pill that holds more than one line, a compact banner.
    static let control: CGFloat = 12
    /// A block inside a screen or card: a banner, an option row, a code, diff or file card.
    static let block: CGFloat = 16
    /// A grouped card, an inbox card, a message bubble, a menu.
    static let card: CGFloat = 24
    /// What docks to an edge: the composer, a docked request card, the session panel.
    static let dock: CGFloat = 28
    /// A bottom sheet.
    static let sheet: CGFloat = 38
}

/// Control sizes, row heights and icon sizes. One height per kind of thing, so the same kind is the same size on
/// every screen.
nonisolated enum DSSize {
    /// The smallest touch target. A smaller control is drawn inside a region this tall.
    static let minTapTarget: CGFloat = 44

    /// Glass circle buttons (back, close, more, compose, filter, copy) and the composer's icon buttons.
    static let circleButton: CGFloat = 44

    /// A full-width button, and the field that sits with one (Sign in, Save key).
    static let buttonLarge: CGFloat = 56

    /// A pill button (Next, Save secret, New chat, Try again).
    static let buttonRegular: CGFloat = 44

    /// A compact button inside a card and every chip (filter, dropdown, host), each inside a 44-point touch target.
    static let controlCompact: CGFloat = 36

    /// A tag that isn't tapped: a status or folder pill.
    static let tagHeight: CGFloat = 28

    /// A text field inside a card.
    static let fieldHeight: CGFloat = 48

    /// A row in a grouped card or a panel: settings, environments, pickers, the session panel.
    static let rowHeight: CGFloat = 56

    /// A row in a menu or in a sheet that lists choices.
    static let menuRowHeight: CGFloat = 48

    /// A row's leading icon badge or circle.
    static let rowIcon: CGFloat = 32

    /// Status dots: small in the title pill, medium for unread and background commands, large on an active chat row.
    static let statusDotSmall: CGFloat = 6
    static let statusDotMedium: CGFloat = 8
    static let statusDotLarge: CGFloat = 10

    /// The status dot's column on a chat row, and its height, so the dot centres on the title's first line.
    static let statusDotSlot: CGFloat = 16

    /// A sheet's drag indicator.
    static let grabberWidth: CGFloat = 36
    static let grabberHeight: CGFloat = 5

    /// A divider's thickness.
    static let hairline: CGFloat = 1
}
