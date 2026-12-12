import SwiftUI

// MARK: - Composer Action State & Attachments

/// Trailing button state of the composer's fixed bottom row.
/// Stop while running with an empty box; Send once there is text or while idle.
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

/// One way to send, offered in the menu a long press on the send button opens: a title and a line under it.
struct DSComposerSendChoice: Identifiable {
    let title: String
    let subtitle: String
    let action: () -> Void

    var id: String { title }
}

/// Input mode of `DSComposerShell`.
nonisolated enum DSComposerMode: Equatable, Sendable {
    case text
    /// Voice dictation mode: cancel, live waveform, mono timer, confirm.
    /// `first` is the place of the first bar in everything heard so far: it grows by one as each level arrives, which
    /// is what lets the wave slide instead of redrawing.
    case listening(elapsed: String, levels: [CGFloat], first: Int = 0)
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
    let sendChoices: [DSComposerSendChoice]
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
        sendChoices: [DSComposerSendChoice] = [],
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
        self.sendChoices = sendChoices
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
            case .listening(let elapsed, let levels, let first):
                voiceBottomRow(elapsed: elapsed, levels: levels, first: first)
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

    private func voiceBottomRow(elapsed: String, levels: [CGFloat], first: Int) -> some View {
        HStack(spacing: DSSpacing.sm) {
            composerIconButton(systemName: "xmark", accessibilityLabel: "Discard voice input") {
                onCancelVoice?()
            }

            waveformView(levels: levels, first: first)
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
            .buttonStyle(DSPressButtonStyle(.icon))
            .accessibilityLabel("Keep transcribed text")
        }
    }

    /// The voice wave: one bar per level, the newest at the right edge. A bar keeps its height for as long as it
    /// shows and is named by its place in everything heard, so each new level slides the whole wave one bar to the
    /// left, the way a recorder's wave runs, instead of every bar changing height at once.
    private func waveformView(levels: [CGFloat], first: Int) -> some View {
        let bars = levels.isEmpty ? [0.2, 0.4, 0.7, 0.9, 0.5, 0.3, 0.6, 0.85, 0.4, 0.25] : levels
        return HStack(spacing: DSSpacing.xs) {
            ForEach(Array(zip(first..., bars)), id: \.0) { _, rawLevel in
                let clamped = min(max(rawLevel, 0), 1)
                Capsule()
                    .fill(clamped > 0.08 ? DSColor.accent : DSColor.grabber)
                    .frame(width: 3, height: reduceMotion ? 10 : (4 + clamped * 22))
                    .transition(.opacity)
            }
        }
        // A narrow composer shows the newest bars: the oldest run off its left edge.
        .frame(maxWidth: .infinity, alignment: .trailing)
        .frame(height: DSSize.tagHeight)
        .clipped()
        .animation(reduceMotion ? nil : DSMotion.wave, value: first)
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
        .buttonStyle(DSPressButtonStyle(.icon))
        .accessibilityLabel(accessibilityLabel)
    }

    /// A tap acts. With `sendChoices` and Send on, holding the button opens a menu of them for this one message.
    @ViewBuilder private var trailingButton: some View {
        if trailingAction == .sendEnabled, !sendChoices.isEmpty {
            Menu {
                ForEach(sendChoices) { choice in
                    Button(action: choice.action) {
                        Text(choice.title)
                        Text(choice.subtitle)
                    }
                }
            } label: {
                trailingLabel
            } primaryAction: {
                onTrailingAction()
            }
            .menuStyle(.button)
            .buttonStyle(DSPressButtonStyle(.icon))
            .accessibilityLabel(trailingAccessibilityLabel)
        } else {
            Button(action: onTrailingAction) { trailingLabel }
                .buttonStyle(DSPressButtonStyle(.icon))
                .disabled(trailingAction == .sendDisabled || trailingAction == .sending)
                .accessibilityLabel(trailingAccessibilityLabel)
        }
    }

    private var trailingLabel: some View {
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
    /// A queued message's arrow: sends it now. Nil leaves the arrow out.
    let onSendNow: (() -> Void)?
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
        onSendNow = nil
        self.onDismiss = onDismiss
    }

    /// A message waiting in the queue: its text alone, an arrow that sends it now and an ✕ that drops it.
    init(
        queued message: String,
        onTap: @escaping () -> Void,
        onSendNow: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        kicker = nil
        self.message = message
        messageLineLimit = 2
        leadingSystemImage = nil
        leadingTint = DSColor.accent
        dismissLabel = "Remove queued message"
        self.onTap = onTap
        self.onSendNow = onSendNow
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
        onSendNow = nil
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

            if let onSendNow {
                Button(action: onSendNow) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(DSColor.accent)
                        .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Steer now")
            }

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
        .buttonStyle(DSPressButtonStyle(.row))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("To-dos, \(progressText): \(activeTitle)")
        .accessibilityHint("Opens to-do list")
    }
}
