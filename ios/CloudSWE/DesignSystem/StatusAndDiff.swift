import SwiftUI

// MARK: - Status Tone & Dot

/// Semantic status tone shared across chat rows, title pills, session panels, and background commands.
nonisolated enum DSStatusTone: Hashable, Sendable {
    case running
    case needsYou
    case unread
    case done
    case failed
    case success
    case idle

    var dotColor: Color {
        switch self {
        case .running: DSColor.statusRunning
        case .needsYou: DSColor.statusNeedsYou
        case .unread: DSColor.statusUnread
        case .done, .idle: DSColor.statusIdle
        case .failed: DSColor.statusError
        case .success: DSColor.statusSuccess
        }
    }

    var textColor: Color {
        switch self {
        case .running: DSColor.accent
        case .needsYou: DSColor.statusNeedsYouText
        case .unread: DSColor.link
        case .done, .idle: DSColor.textSecondary
        case .failed: DSColor.statusError
        case .success: DSColor.statusSuccessText
        }
    }

    var accessibilityName: String {
        switch self {
        case .running: "Running"
        case .needsYou: "Needs you"
        case .unread: "Unread"
        case .done: "Done"
        case .failed: "Failed"
        case .success: "Succeeded"
        case .idle: "Stopped"
        }
    }

    /// Secondary shape used when Differentiate Without Color is enabled.
    var fallbackSymbolName: String? {
        switch self {
        case .running: "circle.dotted"
        case .needsYou: "exclamationmark.circle.fill"
        case .unread: "circle.fill"
        case .failed: "xmark.circle.fill"
        case .success: "checkmark.circle.fill"
        case .done, .idle: "minus.circle.fill"
        }
    }
}

/// Circular status dot in three sizes (6pt pill, 8pt medium, 10pt active row)
/// with an optional running halo and Differentiate Without Color fallback.
struct DSStatusDot: View {
    enum Size {
        case small
        case medium
        case large

        var diameter: CGFloat {
            switch self {
            case .small: DSSize.statusDotSmall
            case .medium: DSSize.statusDotMedium
            case .large: DSSize.statusDotLarge
            }
        }
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityDifferentiateWithoutColor) private var differentiateWithoutColor
    @Environment(\.scenePhase) private var scenePhase
    @State private var pulseExpanded = false

    let tone: DSStatusTone
    let size: Size
    let showsHalo: Bool

    init(tone: DSStatusTone, size: Size = .medium, showsHalo: Bool = false) {
        self.tone = tone
        self.size = size
        self.showsHalo = showsHalo
    }

    private var pulses: Bool { showsHalo && !reduceMotion && scenePhase == .active }

    var body: some View {
        Group {
            if differentiateWithoutColor, let symbol = tone.fallbackSymbolName, size != .small {
                Image(systemName: symbol)
                    .font(.system(size: size.diameter + 2, weight: .bold))
                    .foregroundStyle(tone.dotColor)
            } else {
                ZStack {
                    if showsHalo {
                        Circle()
                            .fill(DSColor.accentRing)
                            .frame(width: size.diameter + 8, height: size.diameter + 8)
                            .scaleEffect(pulseExpanded ? 1.15 : 0.95)
                            .opacity(pulseExpanded ? 0.55 : 1.0)
                    }
                    Circle()
                        .fill(tone.dotColor)
                        .frame(width: size.diameter, height: size.diameter)
                }
                .frame(width: size.diameter, height: size.diameter)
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

// MARK: - Diff Count Label

/// Additions and removals label (`+412 −37`) with tabular digits and semantic green/red contrast.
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

// MARK: - Metadata Pill

/// Small rounded capsule badge used for command exit status, duration, working directory, or file line ranges.
struct DSMetadataPill: View {
    enum Tone {
        case neutral
        case success
        case error
        case accent

        var background: Color {
            switch self {
            case .neutral: DSColor.surfaceSubtle
            case .success: DSColor.statusSuccessSoft
            case .error: DSColor.statusErrorSoft
            case .accent: DSColor.accentSoft
            }
        }

        var foreground: Color {
            switch self {
            case .neutral: DSColor.textSecondary
            case .success: DSColor.statusSuccessText
            case .error: DSColor.statusError
            case .accent: DSColor.accentText
            }
        }

        var iconColor: Color {
            switch self {
            case .neutral: DSColor.textSecondary
            case .success: DSColor.statusSuccess
            case .error: DSColor.statusError
            case .accent: DSColor.accentText
            }
        }
    }

    let text: String
    let systemImage: String?
    let tone: Tone
    let isMonospaced: Bool

    init(
        _ text: String,
        systemImage: String? = nil,
        tone: Tone = .neutral,
        isMonospaced: Bool = false
    ) {
        self.text = text
        self.systemImage = systemImage
        self.tone = tone
        self.isMonospaced = isMonospaced
    }

    var body: some View {
        HStack(spacing: DSSpacing.xs) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(tone.iconColor)
                    .accessibilityHidden(true)
            }
            Text(text)
                .font(isMonospaced ? DSType.codeSmall : DSType.footnoteStrong)
                .monospacedDigit()
                .foregroundStyle(tone.foreground)
                .lineLimit(1)
        }
        .padding(.horizontal, DSSpacing.md)
        .padding(.vertical, DSSpacing.xs)
        .frame(minHeight: DSSize.tagHeight)
        .background(tone.background, in: Capsule())
    }
}
