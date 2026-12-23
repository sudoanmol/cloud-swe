import SwiftUI

private struct GlassSurface<S: InsettableShape>: ViewModifier {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    let shape: S
    let isInteractive: Bool
    let isDocked: Bool

    func body(content: Content) -> some View {
        if reduceTransparency {
            content
                .background(isDocked ? DSColor.glassDockedFill : DSColor.glassFill, in: shape)
                .overlay(shape.strokeBorder(DSColor.borderSubtle, lineWidth: DSSize.hairline))
        } else {
            content
                .glassEffect(.regular.interactive(isInteractive), in: shape)
        }
    }
}

extension View {
    /// Liquid Glass for chrome that floats over content, or a solid fill under Reduce Transparency.
    func dsGlassSurface(in shape: some InsettableShape, interactive: Bool = false, docked: Bool = false) -> some View {
        modifier(GlassSurface(shape: shape, isInteractive: interactive, isDocked: docked))
    }
}

/// A round icon button for a floating header or a sheet. A bar that `NavigationStack` owns takes toolbar items instead.
struct DSGlassCircleButton: View {
    struct Icon {
        let systemName: String
        let label: String
        var size: CGFloat = 17
        var weight = Font.Weight.medium

        static let back = Icon(systemName: "chevron.left", label: "Back", weight: .semibold)
        static let close = Icon(systemName: "xmark", label: "Close", size: 14, weight: .bold)
        static let more = Icon(systemName: "ellipsis", label: "More actions")
        static let copy = Icon(systemName: "doc.on.doc", label: "Copy", size: 16)
        static let checkmark = Icon(systemName: "checkmark", label: "Done", size: 15, weight: .bold)
    }

    enum Appearance {
        /// Over content.
        case glass
        /// Inside a sheet or a docked surface.
        case subtle
        /// The same, a little stronger.
        case muted
    }

    let icon: Icon
    var appearance = Appearance.glass
    var accessibilityLabel: String?
    var isDisabled = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            let image = Image(systemName: icon.systemName)
                .font(.system(size: icon.size, weight: icon.weight))
                .foregroundStyle(DSColor.textPrimary)
                .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                .contentShape(Circle())
            switch appearance {
            case .glass: image.dsGlassSurface(in: Circle(), interactive: true)
            case .subtle: image.background(DSColor.surfaceControl, in: Circle())
            case .muted: image.background(DSColor.surfaceMuted, in: Circle())
            }
        }
        .buttonStyle(DSPressButtonStyle(.icon))
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.4 : 1.0)
        .accessibilityLabel(accessibilityLabel ?? icon.label)
    }
}

/// The chat's title and status, which opens the session panel. With no `action` there is nothing to open yet: the pill
/// shows the same without the chevron, and is not a button.
struct DSTitlePill: View {
    let title: String
    let statusTone: DSStatusTone
    let statusText: String
    let action: (() -> Void)?

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous)
        Button(action: { action?() }) {
            HStack(spacing: DSSpacing.sm) {
                VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                    Text(title)
                        .font(DSType.detailStrong)
                        .foregroundStyle(DSColor.textPrimary)
                    HStack(spacing: DSSpacing.xs) {
                        DSStatusDot(tone: statusTone, size: .small)
                        Text(statusText)
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.textSecondary)
                    }
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)

                if action != nil {
                    DSSymbol(name: "chevron.down", size: 12, tint: DSColor.chevron)
                }
            }
            .padding(.leading, DSSpacing.lg)
            .padding(.trailing, DSSpacing.md)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(shape)
            .dsGlassSurface(in: shape, interactive: true)
        }
        .dynamicTypeSize(.xSmall ... .accessibility2)
        .buttonStyle(DSPressButtonStyle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(title), \(statusText)")
        .accessibilityHint(action == nil ? "" : "Opens session details")
        .disabled(action == nil)
    }
}
