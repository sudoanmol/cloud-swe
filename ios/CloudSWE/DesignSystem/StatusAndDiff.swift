import SwiftUI

nonisolated enum DSStatusTone: Hashable, Sendable {
    case running, needsYou, unread, done, failed, success, idle

    var dotColor: Color { look.dot }
    var textColor: Color { look.text }
    var accessibilityName: String { look.name }
    /// Drawn in place of the dot under Differentiate Without Color.
    var symbolName: String { look.symbol }

    private var look: (dot: Color, text: Color, name: String, symbol: String) {
        switch self {
        case .running: (DSColor.accent, DSColor.accent, "Running", "circle.dotted")
        case .needsYou:
            (DSColor.statusNeedsYou, DSColor.statusNeedsYouText, "Needs you", "exclamationmark.circle.fill")
        case .unread: (DSColor.statusUnread, DSColor.link, "Unread", "circle.fill")
        case .done: (DSColor.statusIdle, DSColor.textSecondary, "Done", "minus.circle.fill")
        case .failed: (DSColor.statusError, DSColor.statusError, "Failed", "xmark.circle.fill")
        case .success: (DSColor.statusSuccess, DSColor.statusSuccessText, "Succeeded", "checkmark.circle.fill")
        case .idle: (DSColor.statusIdle, DSColor.textSecondary, "Stopped", "minus.circle.fill")
        }
    }
}

struct DSStatusDot: View {
    enum Size: CGFloat {
        /// Beside a line of small text.
        case small = 6
        case medium = 8
        /// On an active chat row.
        case large = 10
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityDifferentiateWithoutColor) private var differentiateWithoutColor
    @Environment(\.scenePhase) private var scenePhase
    @State private var pulseExpanded = false

    let tone: DSStatusTone
    let size: Size
    var showsHalo = false

    private var pulses: Bool { showsHalo && !reduceMotion && scenePhase == .active }

    var body: some View {
        let diameter = size.rawValue
        Group {
            if differentiateWithoutColor, size != .small {
                Image(systemName: tone.symbolName)
                    .font(.system(size: diameter + 2, weight: .bold))
                    .foregroundStyle(tone.dotColor)
            } else {
                ZStack {
                    if showsHalo {
                        Circle()
                            .fill(DSColor.accentRing)
                            .frame(width: diameter + 8, height: diameter + 8)
                            .scaleEffect(pulseExpanded ? 1.15 : 0.95)
                            .opacity(pulseExpanded ? 0.55 : 1.0)
                    }
                    Circle()
                        .fill(tone.dotColor)
                }
                .frame(width: diameter, height: diameter)
            }
        }
        // Started whenever the halo shows, also on a dot already on screen, and stopped while the app isn't in front,
        // so a running row draws no frames then.
        .onChange(of: pulses, initial: true) { _, pulses in
            if pulses {
                withAnimation(.easeInOut(duration: 1.6).repeatForever(autoreverses: true)) {
                    pulseExpanded = true
                }
            } else {
                var still = Transaction()
                still.disablesAnimations = true
                withTransaction(still) { pulseExpanded = false }
            }
        }
        .accessibilityLabel(tone.accessibilityName)
    }
}

/// `+412 −37`.
struct DSDiffCountLabel: View {
    let additions: Int
    let deletions: Int
    /// The size of the text the counts sit beside, when that isn't `footnote`.
    var font = DSType.footnote

    var body: some View {
        HStack(spacing: DSSpacing.sm) {
            Text("+\(additions)")
                .foregroundStyle(DSColor.statusSuccessText)
            Text("\u{2212}\(deletions)")
                .foregroundStyle(DSColor.statusError)
        }
        .font(font)
        .monospacedDigit()
        // A count is never broken across lines or cut short, however large.
        .lineLimit(1)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("^[\(additions) line](inflect: true) added, ^[\(deletions) line](inflect: true) removed"))
    }
}

/// A tag that isn't tapped: an exit status, a duration, a folder, a range of lines.
struct DSMetadataPill: View {
    enum Tone {
        case neutral, success, error, accent
    }

    let text: String
    var systemImage: String?
    var tone = Tone.neutral
    var isMonospaced = false

    var body: some View {
        HStack(spacing: DSSpacing.xs) {
            if let systemImage {
                DSSymbol(name: systemImage, size: 11, weight: .bold, tint: colors.icon)
            }
            Text(text)
                .font(isMonospaced ? DSType.codeSmall : DSType.footnoteStrong)
                .monospacedDigit()
                .foregroundStyle(colors.text)
                .lineLimit(1)
        }
        .padding(.horizontal, DSSpacing.md)
        .padding(.vertical, DSSpacing.xs)
        .frame(minHeight: DSSize.tagHeight)
        .background(colors.fill, in: Capsule())
    }

    private var colors: (fill: Color, text: Color, icon: Color) {
        switch tone {
        case .neutral: (DSColor.surfaceSubtle, DSColor.textSecondary, DSColor.textSecondary)
        case .success: (DSColor.statusSuccessSoft, DSColor.statusSuccessText, DSColor.statusSuccess)
        case .error: (DSColor.statusErrorSoft, DSColor.statusError, DSColor.statusError)
        case .accent: (DSColor.accentSoft, DSColor.accentText, DSColor.accentText)
        }
    }
}
