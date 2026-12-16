import SwiftUI

// MARK: - Liquid Glass Surface

/// Applies system Liquid Glass on floating chrome, falling back to a frosted high-contrast fill
/// when Reduce Transparency is enabled.
struct DSGlassSurfaceModifier<S: InsettableShape>: ViewModifier {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    let shape: S
    let tint: Color?
    let isInteractive: Bool
    let isDocked: Bool

    private var resolvedGlass: Glass {
        var glass: Glass = .regular
        if let tint {
            glass = glass.tint(tint)
        }
        if isInteractive {
            glass = glass.interactive()
        }
        return glass
    }

    func body(content: Content) -> some View {
        if reduceTransparency {
            content
                .background(isDocked ? DSColor.glassDockedFill : DSColor.glassFill, in: shape)
                .overlay(shape.strokeBorder(DSColor.borderSubtle, lineWidth: DSSize.hairline))
        } else {
            content
                .glassEffect(resolvedGlass, in: shape)
        }
    }
}

extension View {
    /// Wraps floating chrome in native Liquid Glass (or a solid fallback under Reduce Transparency).
    func dsGlassSurface<S: InsettableShape>(
        in shape: S,
        tint: Color? = nil,
        interactive: Bool = false,
        docked: Bool = false
    ) -> some View {
        modifier(DSGlassSurfaceModifier(shape: shape, tint: tint, isInteractive: interactive, isDocked: docked))
    }
}

// MARK: - Glass Circle Button

/// Standard 44pt floating circle button (back, close, more, compose, search, filter, copy).
/// Use system toolbar items where `NavigationStack` owns the bar; use this for floating headers and sheets.
struct DSGlassCircleButton: View {
    enum Icon {
        case back
        case close
        case more
        case compose
        case search
        case filter
        case copy
        case checkmark
        case custom(systemName: String)

        var systemName: String {
            switch self {
            case .back: "chevron.left"
            case .close: "xmark"
            case .more: "ellipsis"
            case .compose: "square.and.pencil"
            case .search: "magnifyingglass"
            case .filter: "line.3.horizontal.decrease"
            case .copy: "doc.on.doc"
            case .checkmark: "checkmark"
            case .custom(let name): name
            }
        }

        var defaultAccessibilityLabel: String {
            switch self {
            case .back: "Back"
            case .close: "Close"
            case .more: "More actions"
            case .compose: "New chat"
            case .search: "Search"
            case .filter: "Filter"
            case .copy: "Copy"
            case .checkmark: "Done"
            case .custom(let name): name
            }
        }

        var pointSize: CGFloat {
            switch self {
            case .close: 14
            case .checkmark: 15
            case .copy: 16
            case .back, .more, .compose, .search, .filter, .custom: 17
            }
        }

        var weight: Font.Weight {
            switch self {
            case .close, .checkmark: .bold
            case .back, .compose: .semibold
            case .more, .search, .filter, .copy, .custom: .medium
            }
        }
    }

    enum Appearance {
        /// Floating Liquid Glass circle over content (back, more, filter, search).
        case glass
        /// Tinted accent floating circle (compose on Chats).
        case accent
        /// Translucent neutral circle inside sheets and docked surfaces (close, copy, checkmark).
        case subtle
        /// Slightly stronger muted circle on light/dark sheet headers (`Model`, `Background commands`).
        case muted
    }

    let icon: Icon
    let appearance: Appearance
    let accessibilityLabel: String
    let isDisabled: Bool
    let action: () -> Void

    init(
        _ icon: Icon,
        appearance: Appearance = .glass,
        accessibilityLabel: String? = nil,
        isDisabled: Bool = false,
        action: @escaping () -> Void
    ) {
        self.icon = icon
        self.appearance = appearance
        self.accessibilityLabel = accessibilityLabel ?? icon.defaultAccessibilityLabel
        self.isDisabled = isDisabled
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Image(systemName: icon.systemName)
                .font(.system(size: icon.pointSize, weight: icon.weight))
                .foregroundStyle(foregroundColor)
                .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                .contentShape(Circle())
                .modifier(CircleBackgroundModifier(appearance: appearance))
        }
        .buttonStyle(DSPressButtonStyle(.icon))
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.4 : 1.0)
        .accessibilityLabel(accessibilityLabel)
    }

    private var foregroundColor: Color {
        switch appearance {
        case .accent: DSColor.textOnAccent
        case .glass, .subtle, .muted: DSColor.textPrimary
        }
    }

    private struct CircleBackgroundModifier: ViewModifier {
        let appearance: Appearance

        func body(content: Content) -> some View {
            switch appearance {
            case .glass:
                content.dsGlassSurface(in: Circle(), interactive: true)
            case .accent:
                content
                    .background(DSColor.accent, in: Circle())
                    .dsGlassSurface(in: Circle(), tint: DSColor.accent.opacity(0.25), interactive: true)
            case .subtle:
                content.background(DSColor.surfaceControl, in: Circle())
            case .muted:
                content.background(DSColor.surfaceMuted, in: Circle())
            }
        }
    }
}

// MARK: - Title Pill

/// Floating glass chat header pill showing title, status dot + status line, and trailing disclosure chevron.
/// Tapping opens the pull-down session panel. With no `action` there is nothing to open yet: the pill shows the same
/// title and status without the chevron, and is not a button.
struct DSTitlePill: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let title: String
    let statusTone: DSStatusTone
    let statusText: String
    let action: (() -> Void)?

    init(
        title: String,
        statusTone: DSStatusTone,
        statusText: String,
        action: (() -> Void)?
    ) {
        self.title = title
        self.statusTone = statusTone
        self.statusText = statusText
        self.action = action
    }

    var body: some View {
        let cornerRadius: CGFloat = dynamicTypeSize.isAccessibilitySize ? DSRadius.card : 24
        let pillShape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)

        Button(action: { action?() }) {
            HStack(spacing: DSSpacing.sm) {
                VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                    Text(title)
                        .font(DSType.detailStrong)
                        .foregroundStyle(DSColor.textPrimary)
                        .lineLimit(1)

                    HStack(spacing: DSSpacing.xs) {
                        DSStatusDot(tone: statusTone, size: .small)
                        Text(statusText)
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.textSecondary)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if action != nil {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(DSColor.chevron)
                        .accessibilityHidden(true)
                }
            }
            .padding(.leading, DSSpacing.lg)
            .padding(.trailing, DSSpacing.md)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(pillShape)
            .dsGlassSurface(in: pillShape, interactive: true)
        }
        .dynamicTypeSize(.xSmall ... .accessibility2)
        .buttonStyle(DSPressButtonStyle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title), \(statusText)")
        .accessibilityHint(action == nil ? "" : "Opens session details")
        .disabled(action == nil)
    }
}
