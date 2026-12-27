import SwiftUI

/// What the button at the end of the composer does: Stop while the agent runs and the box is empty, Send otherwise.
nonisolated enum ComposerTrailingAction {
    case sendEnabled
    case sendDisabled
    /// A new chat is being created: the send circle spins, and what is being sent stays in the box, dimmed.
    case sending
    case stop
}

/// The message box: its photos, its text, and a row with add, the model, voice and one send-or-stop button, which
/// gives way to the voice bar while it listens.
struct ComposerBox: View {
    @Environment(Navigator.self) private var navigator
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.followLatest) private var followLatest

    let model: ComposerModel
    let context: ComposerContext
    let placeholder: String
    let modelName: String
    let modelEffort: String?
    @Binding var isPickingPhotos: Bool

    private var isListening: Bool { model.listening != nil }
    private var trailingAction: ComposerTrailingAction { model.trailingAction(in: context) }

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            if !model.images.isEmpty {
                photos
                    .opacity(contentOpacity)
            }

            TextField(
                placeholder, text: text, prompt: Text(placeholder).foregroundStyle(DSColor.textPlaceholder),
                axis: .vertical
            )
            .accessibilityLabel("Message")
            .font(DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .lineLimit(1...6)
            .padding(.horizontal, DSSpacing.sm)
            .opacity(contentOpacity)

            Group {
                if isListening { voiceRow } else { standardRow }
            }
            .transition(reduceMotion ? .opacity : AnyTransition(.blurReplace))
        }
        .animation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion), value: isListening)
        // A tick as dictation starts and as it ends.
        .sensoryFeedback(.impact(weight: .light), trigger: isListening)
        .padding(DSSpacing.md)
        .dsGlassSurface(in: .rect(cornerRadius: DSRadius.dock, style: .continuous), docked: true)
        // While a new chat takes the message, nothing in the box can be changed.
        .disabled(model.isSubmitting)
    }

    /// While listening the box shows what was heard and can't be typed in.
    private var text: Binding<String> {
        Binding(
            get: { model.listening?.fullText ?? model.text },
            set: { if model.listening == nil { model.text = $0 } }
        )
    }

    private var contentOpacity: Double {
        trailingAction == .sending ? 0.65 : 1
    }

    private var photos: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: DSSpacing.sm) {
                ForEach(model.images.enumerated(), id: \.element.id) { index, image in
                    thumbnail(image)
                        .frame(width: 64, height: 64)
                        .clipShape(.rect(cornerRadius: DSRadius.control, style: .continuous))
                        .overlay(alignment: .topTrailing) { removeButton(image, number: index + 1) }
                        .padding(.top, DSSpacing.md)
                        .padding(.trailing, DSSpacing.md)
                }
            }
            .padding(.horizontal, DSSpacing.sm)
        }
    }

    @ViewBuilder private func thumbnail(_ image: ComposerImage) -> some View {
        if let thumbnail = image.thumbnail {
            Image(uiImage: thumbnail)
                .resizable()
                .scaledToFill()
        } else {
            DSColor.surfaceMuted
                .overlay {
                    Image(systemName: "photo")
                        .font(.system(size: 20))
                        .foregroundStyle(DSColor.textSecondary)
                }
        }
    }

    private func removeButton(_ image: ComposerImage, number: Int) -> some View {
        Button {
            model.removeImage(image.id)
        } label: {
            DSSymbol(name: "xmark", size: 10, weight: .bold, tint: DSColor.textOnInverted)
                .frame(width: 22, height: 22)
                .background(DSColor.invertedSurface, in: Circle())
                .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .offset(x: 20, y: -20)
        .accessibilityLabel("Remove Image \(number)\(image.state == .failed ? ", couldn't be read" : "")")
    }

    private var standardRow: some View {
        HStack(spacing: DSSpacing.sm) {
            iconButton("plus", label: "Add attachment") {
                if model.imageRoom > 0 { isPickingPhotos = true }
            }

            DSDropdownChip(title: modelName, secondaryTitle: modelEffort) { navigator.open(.modelPicker) }
                .minimumScaleFactor(0.8)
                .frame(maxWidth: .infinity, alignment: .leading)

            iconButton("mic", label: "Voice input", action: model.startListening)
            trailingButton
        }
    }

    private var voiceRow: some View {
        HStack(spacing: DSSpacing.sm) {
            iconButton("xmark", label: "Discard voice input", action: model.cancelListening)

            DSVoiceWave(track: model.wave)
                .accessibilityHidden(true)

            Button {
                Task { await model.finishListening() }
            } label: {
                circle(DSColor.accent) { accentSymbol("checkmark") }
            }
            .buttonStyle(DSPressButtonStyle(.icon))
            .accessibilityLabel("Keep transcribed text")
        }
    }

    private func iconButton(_ systemName: String, label: String, action: @escaping () -> Void) -> some View {
        DSGlassCircleButton(icon: .init(systemName: systemName, label: label), appearance: .subtle, action: action)
    }

    /// A tap acts. While it would steer, holding the button offers the other way for this one message: steer now, or
    /// wait for the end of the turn.
    @ViewBuilder private var trailingButton: some View {
        if model.offersSendChoice(in: context) {
            Menu {
                sendChoice("Steer now", "Lands at the agent's next step", queueing: false)
                sendChoice("Queue", "Runs after this turn", queueing: true)
            } label: {
                trailingLabel
            } primaryAction: {
                tapTrailing()
            }
            .menuStyle(.button)
            .buttonStyle(DSPressButtonStyle(.icon))
            .accessibilityLabel("Send message")
        } else {
            Button(action: tapTrailing) { trailingLabel }
                .buttonStyle(DSPressButtonStyle(.icon))
                .disabled(trailingAction == .sendDisabled || trailingAction == .sending)
                .accessibilityLabel(trailingAccessibilityLabel)
        }
    }

    private func sendChoice(_ title: String, _ subtitle: String, queueing: Bool) -> some View {
        Button {
            model.send(in: context, queueing: queueing)
            followLatest()
        } label: {
            Text(title)
            Text(subtitle)
        }
    }

    private func tapTrailing() {
        let sends = trailingAction == .sendEnabled && model.edit == nil
        // Before the box is disabled for the send: one disabled with the keyboard up takes it back when it is enabled,
        // which raised the keyboard over the new chat while this sheet closed.
        if sends, context.conversation == nil { UIApplication.shared.dismissKeyboard() }
        model.tapTrailing(in: context)
        if sends { followLatest() }
    }

    @ViewBuilder private var trailingLabel: some View {
        switch trailingAction {
        case .sendEnabled:
            circle(DSColor.accent) { accentSymbol("arrow.up") }
        case .sendDisabled:
            circle(DSColor.controlTrack) { accentSymbol("arrow.up") }
        case .sending:
            circle(DSColor.accent) {
                ProgressView()
                    .controlSize(.small)
                    .tint(DSColor.textOnAccent)
            }
        case .stop:
            circle(DSColor.surfaceControl) {
                RoundedRectangle(cornerRadius: 3, style: .continuous)
                    .fill(DSColor.textPrimary)
                    .frame(width: 13, height: 13)
            }
        }
    }

    private var trailingAccessibilityLabel: String {
        switch trailingAction {
        case .sendEnabled, .sendDisabled: "Send message"
        case .sending: "Starting chat"
        case .stop: "Stop agent"
        }
    }

    private func accentSymbol(_ systemName: String) -> some View {
        DSSymbol(name: systemName, size: 17, weight: .bold, tint: DSColor.textOnAccent)
    }

    private func circle(_ fill: Color, @ViewBuilder content: () -> some View) -> some View {
        content()
            .frame(width: DSSize.circleButton, height: DSSize.circleButton)
            .background(fill, in: Circle())
            .contentShape(Circle())
    }
}
