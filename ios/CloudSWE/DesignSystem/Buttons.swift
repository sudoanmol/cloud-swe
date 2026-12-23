import SwiftUI

/// A pill for the main action, inside a 44pt tap region whatever its size.
struct DSPrimaryButton: View {
    enum Style {
        case accent
        /// Ink on paper, for an action that floats over content.
        case inverted
        case destructiveTinted
    }

    enum Size {
        /// The one action of a whole screen.
        case large
        case regular
        /// Inside a card.
        case compact
    }

    let title: String
    var systemImage: String?
    var style = Style.accent
    var size = Size.regular
    var fullWidth = false
    var isLoading = false
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.sm) {
                if isLoading {
                    ProgressView()
                        .tint(colors.label)
                } else if let systemImage {
                    DSSymbol(name: systemImage, size: 16)
                }
                Text(title)
                    .font(size == .compact ? DSType.detailStrong : DSType.bodyStrong)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
            }
            .foregroundStyle(colors.label)
            .padding(.horizontal, size == .compact ? DSSize.compactInset : DSSpacing.xxl)
            .padding(.vertical, DSSpacing.sm)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: minHeight)
            .background(colors.fill, in: Capsule())
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isDisabled || isLoading)
        .opacity(isDisabled ? 0.45 : 1.0)
    }

    private var minHeight: CGFloat {
        switch size {
        case .large: DSSize.buttonLarge
        case .regular: DSSize.minTapTarget
        case .compact: DSSize.controlCompact
        }
    }

    private var colors: (fill: Color, label: Color) {
        switch style {
        case .accent: (DSColor.accent, DSColor.textOnAccent)
        case .inverted: (DSColor.invertedSurface, DSColor.textOnInverted)
        case .destructiveTinted: (DSColor.statusErrorSoft, DSColor.statusError)
        }
    }
}

struct DSSecondaryButton: View {
    enum Style {
        case filled, outlined
        /// Text alone.
        case plain
        /// A white pill over the screen's background.
        case surface
    }

    let title: String
    var systemImage: String?
    let style: Style
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.sm) {
                if let systemImage {
                    DSSymbol(name: systemImage, size: 14)
                }
                Text(title)
                    .font(style == .surface ? DSType.footnoteStrong : DSType.detailStrong)
                    .lineLimit(2)
            }
            .foregroundStyle(style == .plain ? DSColor.textSecondary : DSColor.textPrimary)
            .padding(.horizontal, look.inset)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.controlCompact)
            .background {
                Capsule()
                    .fill(look.fill)
                    .strokeBorder(style == .outlined ? DSColor.borderSubtle : .clear, lineWidth: DSSize.hairline)
            }
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.45 : 1.0)
    }

    private var look: (inset: CGFloat, fill: Color) {
        switch style {
        case .filled: (DSSize.compactInset, DSColor.surfaceSubtle)
        case .outlined: (DSSpacing.lg, .clear)
        case .plain: (DSSpacing.sm, .clear)
        case .surface: (DSSpacing.md, DSColor.surface)
        }
    }
}

/// A chip that filters a list. A count of zero isn't shown.
struct DSFilterChip: View {
    enum CountTone {
        case accent, warning
    }

    let title: String
    var count = 0
    var countTone = CountTone.accent
    let isSelected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.sm) {
                Text(title)
                    .foregroundStyle(isSelected ? DSColor.textOnInverted : DSColor.textPrimary)
                if count > 0 {
                    Text("\(count)")
                        .monospacedDigit()
                        .foregroundStyle(isSelected ? DSColor.textOnInverted : countColor)
                }
            }
            .font(DSType.detailStrong)
            .lineLimit(1)
            .modifier(ChipShape(fill: isSelected ? DSColor.invertedSurface : DSColor.surfaceSubtle))
        }
        .buttonStyle(DSPressButtonStyle())
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityLabel(count > 0 ? "\(title), \(count)" : title)
    }

    private var countColor: Color {
        countTone == .accent ? DSColor.accent : DSColor.statusNeedsYouText
    }
}

/// The row of filter chips under a tab's title, the same on every tab: it starts at the screen's edge, takes no
/// space above itself, and scrolls sideways when large text makes the chips wider than the screen. The first section
/// under it leaves `DSSpacing.md`.
struct DSFilterChipBar<Chips: View>: View {
    @ViewBuilder let chips: Chips

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: DSSpacing.sm) {
                chips
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    }
}

/// A chip that opens a choice. Without an action it is only drawn, as the label of a `Menu`.
struct DSDropdownChip: View {
    enum Surface {
        /// Inside the composer.
        case control
        /// Over the screen's background.
        case surface
    }

    let title: String
    var secondaryTitle: String?
    var systemImage: String?
    var isMonospaced = false
    var showsChevron = true
    var surface = Surface.control
    var action: (() -> Void)?

    var body: some View {
        if let action {
            Button(action: action) { chip }
                .buttonStyle(DSPressButtonStyle())
                .accessibilityLabel(secondaryTitle.map { "\(title) \($0)" } ?? title)
        } else {
            chip
        }
    }

    private var chip: some View {
        HStack(spacing: DSSpacing.sm) {
            if let systemImage {
                DSSymbol(name: systemImage, size: 13, tint: DSColor.textPrimary)
            }
            label
                .lineLimit(1)
            if showsChevron {
                DSSymbol(name: "chevron.down", size: 10, weight: .bold, tint: DSColor.textTertiary)
            }
        }
        .modifier(ChipShape(fill: surface == .control ? DSColor.surfaceControl : DSColor.surface))
    }

    /// One text, so a label too long for its place shrinks evenly, and the title is the last to be cut.
    private var label: Text {
        let title = Text(title)
            .font(isMonospaced ? DSType.codeSmall : DSType.detailStrong)
            .foregroundStyle(DSColor.textPrimary)
        guard let secondaryTitle else { return title }
        let secondary = Text(secondaryTitle).font(DSType.detail).foregroundStyle(DSColor.textSecondary)
        return Text("\(title) \(secondary)")
    }
}

/// A 36pt capsule in a 44pt tap region.
struct ChipShape: ViewModifier {
    let fill: Color

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, DSSpacing.md)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.controlCompact)
            .background(fill, in: Capsule())
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
    }
}
