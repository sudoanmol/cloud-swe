import SwiftUI

// MARK: - Composer Action State & Attachments

/// Trailing button state of the composer's fixed bottom row.
/// Per board rules: Stop while running with an empty box; Send once there is text or while idle.
nonisolated enum DSComposerTrailingAction: Equatable, Sendable {
    case sendEnabled
    case sendDisabled
    /// A new chat is being created: the send circle spins, and what is being sent stays in the box, dimmed.
    case sending
    case stop
}

/// Plain-value thumbnail item shown above the composer input text.
struct DSComposerAttachment: Identifiable, Sendable {
    let id: String
    let label: String
    let image: Image?

    init(id: String, label: String, image: Image? = nil) {
        self.id = id
        self.label = label
        self.image = image
    }
}

/// Input mode of `DSComposerShell`.
nonisolated enum DSComposerMode: Equatable, Sendable {
    case text
    /// Voice dictation mode (`09e`): cancel, live waveform, mono timer, confirm.
    case listening(elapsed: String, levels: [CGFloat])
}

// MARK: - Composer Shell

/// Floating rounded-28 chat composer container with optional attachment thumbnails, multiline text input,
/// and a fixed bottom row (add, model chip, voice, and one send-or-stop button) or voice-listening bar.
struct DSComposerShell: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Binding var text: String
    let placeholder: String
    let modelName: String
    let modelEffort: String?
    let attachments: [DSComposerAttachment]
    let mode: DSComposerMode
    let trailingAction: DSComposerTrailingAction
    let onAdd: () -> Void
    let onModelTap: () -> Void
    let onVoiceTap: () -> Void
    let onTrailingAction: () -> Void
    let onRemoveAttachment: ((String) -> Void)?
    let onCancelVoice: (() -> Void)?
    let onConfirmVoice: (() -> Void)?

    init(
        text: Binding<String>,
        placeholder: String = "Reply…",
        modelName: String,
        modelEffort: String? = nil,
        attachments: [DSComposerAttachment] = [],
        mode: DSComposerMode = .text,
        trailingAction: DSComposerTrailingAction,
        onAdd: @escaping () -> Void,
        onModelTap: @escaping () -> Void,
        onVoiceTap: @escaping () -> Void,
        onTrailingAction: @escaping () -> Void,
        onRemoveAttachment: ((String) -> Void)? = nil,
        onCancelVoice: (() -> Void)? = nil,
        onConfirmVoice: (() -> Void)? = nil
    ) {
        self._text = text
        self.placeholder = placeholder
        self.modelName = modelName
        self.modelEffort = modelEffort
        self.attachments = attachments
        self.mode = mode
        self.trailingAction = trailingAction
        self.onAdd = onAdd
        self.onModelTap = onModelTap
        self.onVoiceTap = onVoiceTap
        self.onTrailingAction = onTrailingAction
        self.onRemoveAttachment = onRemoveAttachment
        self.onCancelVoice = onCancelVoice
        self.onConfirmVoice = onConfirmVoice
    }

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            if !attachments.isEmpty {
                attachmentRow
                    .opacity(contentOpacity)
            }

            TextField(placeholder, text: $text, prompt: promptText, axis: .vertical)
                .accessibilityLabel("Message")
                .font(DSType.body)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(1...6)
                .padding(.horizontal, DSSpacing.sm)
                .opacity(contentOpacity)

            switch mode {
            case .text:
                standardBottomRow
            case .listening(let elapsed, let levels):
                voiceBottomRow(elapsed: elapsed, levels: levels)
            }
        }
        .padding(.top, DSSpacing.md)
        .padding(.horizontal, DSSpacing.md)
        .padding(.bottom, DSSpacing.md)
        .dsGlassSurface(
            in: RoundedRectangle(cornerRadius: DSRadius.dock, style: .continuous),
            docked: true
        )
    }

    private var contentOpacity: Double {
        trailingAction == .sending ? 0.65 : 1
    }

    private var promptText: Text {
        Text(placeholder)
            .foregroundStyle(DSColor.textPlaceholder)
    }

    // MARK: - Attachments

    private var attachmentRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: DSSpacing.sm) {
                ForEach(attachments) { item in
                    ZStack(alignment: .topTrailing) {
                        Group {
                            if let image = item.image {
                                image
                                    .resizable()
                                    .scaledToFill()
                            } else {
                                RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
                                    .fill(DSColor.surfaceMuted)
                                    .overlay {
                                        Image(systemName: "photo")
                                            .font(.system(size: 20))
                                            .foregroundStyle(DSColor.textSecondary)
                                    }
                            }
                        }
                        .frame(width: 64, height: 64)
                        .clipShape(RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous))

                        if let onRemoveAttachment {
                            Button {
                                onRemoveAttachment(item.id)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 10, weight: .bold))
                                    .foregroundStyle(DSColor.textOnInverted)
                                    .frame(width: 22, height: 22)
                                    .background(DSColor.invertedSurface, in: Circle())
                                    .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .offset(x: 20, y: -20)
                            .accessibilityLabel("Remove \(item.label)")
                        }
                    }
                    .padding(.top, DSSpacing.md)
                    .padding(.trailing, DSSpacing.md)
                }
            }
            .padding(.horizontal, DSSpacing.sm)
        }
    }

    // MARK: - Bottom Rows

    private var standardBottomRow: some View {
        HStack(spacing: DSSpacing.sm) {
            composerIconButton(systemName: "plus", accessibilityLabel: "Add attachment", action: onAdd)

            DSDropdownChip(
                modelName,
                secondaryTitle: modelEffort,
                showsChevron: true,
                surface: .control,
                action: onModelTap
            )

            Spacer(minLength: 0)

            composerIconButton(systemName: "mic", accessibilityLabel: "Voice input", action: onVoiceTap)

            trailingButton
        }
    }

    private func voiceBottomRow(elapsed: String, levels: [CGFloat]) -> some View {
        HStack(spacing: DSSpacing.sm) {
            composerIconButton(systemName: "xmark", accessibilityLabel: "Discard voice input") {
                onCancelVoice?()
            }

            waveformView(levels: levels)
                .frame(maxWidth: .infinity)
                .accessibilityHidden(true)

            Text(elapsed)
                .font(DSType.footnote)
                .monospacedDigit()
                .foregroundStyle(DSColor.textSecondary)

            Button {
                onConfirmVoice?()
            } label: {
                Image(systemName: "checkmark")
                    .font(.system(size: 17, weight: .bold))
                    .foregroundStyle(DSColor.textOnAccent)
                    .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                    .background(DSColor.accent, in: Circle())
                    .contentShape(Circle())
            }
            .buttonStyle(DSPressButtonStyle(pressedScale: 0.94))
            .accessibilityLabel("Keep transcribed text")
        }
    }

    private func waveformView(levels: [CGFloat]) -> some View {
        let bars = levels.isEmpty ? [0.2, 0.4, 0.7, 0.9, 0.5, 0.3, 0.6, 0.85, 0.4, 0.25] : levels
        return HStack(spacing: DSSpacing.xs) {
            ForEach(Array(bars.enumerated()), id: \.offset) { _, rawLevel in
                let clamped = min(max(rawLevel, 0.12), 1.0)
                let height = reduceMotion ? 10 : (4 + clamped * 22)
                Capsule()
                    .fill(clamped > 0.15 ? DSColor.accent : DSColor.grabber)
                    .frame(width: 3, height: height)
            }
        }
        .frame(height: DSSize.tagHeight)
        .animation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion), value: levels)
    }

    private func composerIconButton(
        systemName: String,
        accessibilityLabel: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(DSColor.textPrimary)
                .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                .background(DSColor.surfaceControl, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.94))
        .accessibilityLabel(accessibilityLabel)
    }

    private var trailingButton: some View {
        Button(action: onTrailingAction) {
            Group {
                switch trailingAction {
                case .sendEnabled:
                    Image(systemName: "arrow.up")
                        .font(.system(size: 17, weight: .bold))
                        .foregroundStyle(DSColor.textOnAccent)
                        .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                        .background(DSColor.accent, in: Circle())
                case .sendDisabled:
                    Image(systemName: "arrow.up")
                        .font(.system(size: 17, weight: .bold))
                        .foregroundStyle(DSColor.textOnAccent)
                        .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                        .background(DSColor.controlTrack, in: Circle())
                case .sending:
                    ProgressView()
                        .controlSize(.small)
                        .tint(DSColor.textOnAccent)
                        .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                        .background(DSColor.accent, in: Circle())
                case .stop:
                    RoundedRectangle(cornerRadius: 3, style: .continuous)
                        .fill(DSColor.textPrimary)
                        .frame(width: 13, height: 13)
                        .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                        .background(DSColor.surfaceControl, in: Circle())
                }
            }
            .contentShape(Circle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.94))
        .disabled(trailingAction == .sendDisabled || trailingAction == .sending)
        .accessibilityLabel(trailingAccessibilityLabel)
    }

    private var trailingAccessibilityLabel: String {
        switch trailingAction {
        case .sendEnabled, .sendDisabled: "Send message"
        case .sending: "Starting chat"
        case .stop: "Stop agent"
        }
    }
}

// MARK: - Composer Banner Strip

/// Docked glass strip placed directly above the composer for steering queue, kept draft, or edit-message notice,
/// and for an error, which has an icon in place of the small label and is shown in full.
struct DSComposerBannerStrip: View {
    /// The small label over the text. An error has none.
    let kicker: String?
    /// The text the strip holds, such as a queued message. A strip that is only a notice has none.
    let message: String?
    /// Two lines for a summary of someone's own message. Nil shows the whole text, as an error needs.
    let messageLineLimit: Int?
    let leadingSystemImage: String?
    let leadingTint: Color
    let dismissLabel: String
    let onTap: (() -> Void)?
    let onDismiss: () -> Void

    init(
        kicker: String,
        message: String? = nil,
        leadingSystemImage: String? = nil,
        onTap: (() -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.kicker = kicker
        self.message = message
        messageLineLimit = 2
        self.leadingSystemImage = leadingSystemImage
        leadingTint = DSColor.accent
        dismissLabel = "Dismiss \(kicker.lowercased())"
        self.onTap = onTap
        self.onDismiss = onDismiss
    }

    /// Something didn't work: the whole sentence beside a warning mark.
    init(error: String, onDismiss: @escaping () -> Void) {
        kicker = nil
        message = error
        messageLineLimit = nil
        leadingSystemImage = "exclamationmark.triangle"
        leadingTint = DSColor.statusError
        dismissLabel = "Dismiss error"
        onTap = nil
        self.onDismiss = onDismiss
    }

    var body: some View {
        HStack(spacing: DSSpacing.sm) {
            Group {
                if let onTap {
                    Button(action: onTap) {
                        labelContent
                    }
                    .buttonStyle(.plain)
                } else {
                    labelContent
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(DSColor.textSecondary)
                    .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(dismissLabel)
        }
        .padding(.vertical, DSSpacing.xs)
        .padding(.leading, DSSpacing.lg)
        .padding(.trailing, DSSpacing.sm)
        .dsGlassSurface(
            in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous),
            docked: true
        )
    }

    private var labelContent: some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
            if let leadingSystemImage {
                Image(systemName: leadingSystemImage)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(leadingTint)
                    .accessibilityHidden(true)
            }

            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                if let kicker {
                    Text(kicker)
                        .dsSectionHeaderStyle()
                        .lineLimit(1)
                }

                if let message {
                    Text(message)
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textPrimary)
                        .lineSpacing(2)
                        .lineLimit(messageLineLimit)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.vertical, DSSpacing.sm)
        .contentShape(Rectangle())
    }
}

// MARK: - To-Do Strip

/// Compact 44pt floating glass pill above the composer showing the active to-do item and progress (`2 of 3`).
struct DSTodoStrip: View {
    let activeTitle: String
    let progressText: String
    let progressFraction: Double
    let action: () -> Void

    init(
        activeTitle: String,
        progressText: String,
        progressFraction: Double = 0.35,
        action: @escaping () -> Void
    ) {
        self.activeTitle = activeTitle
        self.progressText = progressText
        self.progressFraction = progressFraction
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.sm) {
                ZStack {
                    Circle()
                        .stroke(DSColor.controlTrack, lineWidth: 2.4)
                    Circle()
                        .trim(from: 0, to: min(max(progressFraction, 0.15), 1.0))
                        .stroke(DSColor.accent, style: StrokeStyle(lineWidth: 2.4, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                }
                .frame(width: 18, height: 18)
                .accessibilityHidden(true)

                Text(activeTitle)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)

                Text(progressText)
                    .font(DSType.footnoteStrong)
                    .monospacedDigit()
                    .foregroundStyle(DSColor.textSecondary)

                Image(systemName: "chevron.up")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(DSColor.textSecondary)
                    .accessibilityHidden(true)
            }
            .padding(.leading, DSSpacing.md)
            .padding(.trailing, DSSpacing.md)
            .padding(.vertical, DSSpacing.sm)
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Capsule())
            .dsGlassSurface(in: Capsule(), interactive: true, docked: true)
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.98))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("To-dos, \(progressText): \(activeTitle)")
        .accessibilityHint("Opens to-do list")
    }
}
