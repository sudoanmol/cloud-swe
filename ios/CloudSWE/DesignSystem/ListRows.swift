import SwiftUI

struct DSGroupedCard<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(spacing: 0) {
            content
        }
        .background(DSColor.surface, in: .rect(cornerRadius: DSRadius.card, style: .continuous))
    }
}

/// The line between two rows inside a card or panel.
struct DSSeparator: View {
    var body: some View {
        Rectangle()
            .fill(DSColor.separatorSubtle)
            .frame(height: DSSize.hairline)
    }
}

/// A symbol beside words, or in a button with its own label: VoiceOver skips it.
struct DSSymbol: View {
    let name: String
    let size: CGFloat
    var weight = Font.Weight.semibold
    /// Nil keeps the colour of what is around it.
    var tint: Color?

    var body: some View {
        let symbol = Image(systemName: name)
            .font(.system(size: size, weight: weight))
            .accessibilityHidden(true)
        if let tint {
            symbol.foregroundStyle(tint)
        } else {
            symbol
        }
    }
}

struct DSSettingsRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let title: String
    var subtitle: String?
    var value: String?
    var badgeSystemImage: String?
    var badgeColor = DSColor.badgeKey
    var showsChevron = true
    var isSelected = false
    var showsSeparator = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: DSSpacing.md) {
                if let badgeSystemImage {
                    DSSymbol(name: badgeSystemImage, size: 14, tint: DSColor.badgeIconForeground)
                        .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
                        .background(badgeColor, in: .rect(cornerRadius: DSRadius.icon, style: .continuous))
                }

                // The value and the chevron sit closer to each other than the icon does to the title, which leaves a
                // value such as "Opus 5.6 · Medium" its full width on the narrowest phone.
                HStack(spacing: DSSpacing.sm) {
                    if dynamicTypeSize.isAccessibilitySize {
                        VStack(alignment: .leading, spacing: DSSpacing.xs) {
                            titleBlock
                            valueLabel
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        // The title keeps its line and its size; a value too long for what is left is cut short.
                        titleBlock
                            .layoutPriority(1)
                        Spacer(minLength: 0)
                        valueLabel
                    }

                    if isSelected {
                        DSSymbol(name: "checkmark", size: 16, weight: .bold, tint: DSColor.accent)
                    } else if showsChevron {
                        DSSymbol(name: "chevron.right", size: 13, tint: DSColor.chevron)
                    }
                }
            }
            .padding(.horizontal, DSSpacing.lg)
            .padding(.vertical, DSSpacing.md)
            .frame(minHeight: DSSize.rowHeight)
            .contentShape(Rectangle())

            if showsSeparator {
                DSSeparator()
                    .padding(.leading, DSSpacing.lg + (badgeSystemImage != nil ? DSSize.rowIcon + DSSpacing.md : 0))
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var titleBlock: some View {
        VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
            Text(title)
                .font(DSType.body)
                .foregroundStyle(DSColor.textPrimary)
            if let subtitle {
                Text(subtitle)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
            }
        }
    }

    @ViewBuilder private var valueLabel: some View {
        if let value {
            Text(value)
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
                .lineLimit(1)
        }
    }
}

/// A row of a card that does something: adds an item, or removes everything.
struct DSActionRow: View {
    enum Style {
        case accent(systemImage: String)
        case destructive
    }

    let title: String
    let style: Style
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Group {
                switch style {
                case .accent(let systemImage):
                    HStack(spacing: DSSpacing.sm) {
                        DSSymbol(name: systemImage, size: 15, weight: .bold)
                        Text(title)
                    }
                    .foregroundStyle(DSColor.accent)
                    .frame(maxWidth: .infinity, alignment: .leading)
                case .destructive:
                    Text(title)
                        .foregroundStyle(DSColor.statusError)
                        .frame(maxWidth: .infinity)
                }
            }
            .font(DSType.body)
            .frame(minHeight: DSSize.rowHeight)
            .padding(.horizontal, DSSpacing.lg)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(.row))
    }
}

/// The one section header: uppercase, at the screen's edge, in every tab, sheet and card. A section leaves
/// `DSSpacing.sectionGap` above it and `DSSpacing.sm` between it and its content.
struct DSSectionHeader: View {
    enum Alignment {
        /// Starts at the screen's edge. For a header in a stack that has no margin of its own.
        case grouped
        /// Adds no margin. For a header inside a stack that already starts at the screen's edge.
        case flush
    }

    let title: String
    let alignment: Alignment

    init(_ title: String, alignment: Alignment = .grouped) {
        self.title = title
        self.alignment = alignment
    }

    var body: some View {
        Text(title)
            .dsSectionHeaderStyle()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, alignment == .grouped ? DSSpacing.screenMargin : 0)
            .accessibilityAddTraits(.isHeader)
    }
}
