import PhotosUI
import SwiftUI

/// The message composer at the bottom of a chat and on the new-chat screen, with the strips above it: a waiting message,
/// a kept draft, an edit in progress, a notice. The owner gives it the side margins.
struct ComposerView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.followLatest) private var followLatest
    @Environment(\.scenePhase) private var scenePhase

    let model: ComposerModel
    let context: ComposerContext
    let modelName: String
    let modelEffort: String?
    /// Without one, the box reads "Reply…", or "Steer the agent…" while the agent runs.
    var placeholder: String?

    @State private var isPickingPhotos = false
    @State private var picked: [PhotosPickerItem] = []

    var body: some View {
        VStack(spacing: DSSpacing.sm) {
            strips
            ComposerBox(
                model: model, context: context,
                placeholder: placeholder ?? (context.activeRun == nil || context.isWaiting ? "Reply…" : "Steer the agent…"),
                modelName: modelName, modelEffort: modelEffort, isPickingPhotos: $isPickingPhotos)
        }
        .animation(DSMotion.adaptive(reduceMotion: reduceMotion), value: stripIDs)
        // Dictation ends when its composer leaves the screen or the app leaves the foreground, keeping what was
        // heard: the composer's model outlives the screen, and the microphone stayed on behind it.
        .onDisappear(perform: endListening)
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { endListening() }
        }
        .photosPicker(
            isPresented: $isPickingPhotos, selection: $picked, maxSelectionCount: max(model.imageRoom, 1),
            selectionBehavior: .ordered, matching: .images, preferredItemEncoding: .current
        )
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            model.addImages(items.map { item in
                {
                    guard let data = try await item.loadTransferable(type: Data.self) else {
                        throw ComposerImageError.unreadable
                    }
                    return data
                }
            })
        }
        .alert("Remove what came after?", isPresented: Bindable(model).isConfirmingEdit) {
            Button("Remove and send", role: .destructive) {
                model.confirmEdit(in: context)
                followLatest()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(model.editConfirmation)
        }
    }

    private func endListening() {
        guard model.listening != nil else { return }
        Task { await model.finishListening() }
    }

    // MARK: Strips

    @ViewBuilder private var strips: some View {
        ForEach(model.sending(in: context)) { sending in
            SendingLine(sending: sending)
                .transition(stripTransition)
        }
        if let notice {
            ComposerStrip(error: notice) { model.notice = nil }
                .transition(stripTransition)
        }
        if model.edit != nil {
            ComposerStrip(kicker: "Editing", leadingSystemImage: "pencil") { model.cancelEditing() }
                .transition(stripTransition)
        }
        if let kept = model.kept {
            ComposerStrip(
                kicker: "Draft kept · Tap to restore", message: kept.summary, onTap: model.restoreKept,
                onDismiss: model.discardKept
            )
            .accessibilityHint("Puts the kept draft back in the message box")
            .transition(stripTransition)
        }
        ForEach(model.waiting(in: context)) { input in
            let isQueued = input.mode.known == .followUp
            ComposerStrip(
                kicker: isQueued ? nil : "Lands at the next step",
                message: ComposerDraft.summary(input.text, images: input.attachments.count),
                onTap: { model.takeBack(input, in: context) },
                onSendNow: isQueued ? { model.steerNow(input, in: context) } : nil,
                onDismiss: { model.discard(input, in: context) }
            )
            .accessibilityHint("Takes the message back to edit it")
            .transition(stripTransition)
        }
    }

    /// The last refusal, and why Send is off when the draft is over a limit. Dismissing clears the refusal; the limit
    /// line stays until the draft fits.
    private var notice: String? {
        let lines = [model.notice, model.overLimit].compactMap(\.self)
        return lines.isEmpty ? nil : lines.joined(separator: " ")
    }

    private var stripTransition: AnyTransition {
        reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity)
    }

    private var stripIDs: [String] {
        model.sending(in: context).map(\.id.rawValue)
            + [notice, model.edit.map { _ in "edit" }, model.kept.map { _ in "kept" }].compactMap(\.self)
            + model.waiting(in: context).map(\.runId.rawValue)
    }
}

/// A message on its way: a small spinner and where it is. A plain system-styled line.
private struct SendingLine: View {
    let sending: ComposerSending

    var body: some View {
        HStack(spacing: DSSpacing.sm) {
            ProgressView()
                .controlSize(.mini)
            Text(sending.line)
                .font(DSType.footnote)
                .foregroundStyle(sending.status == .noAnswer ? DSColor.statusNeedsYouText : DSColor.textSecondary)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, DSSpacing.md)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(sending.line) \(sending.text)")
    }
}

/// A glass strip over the composer: a queued message, a kept draft, an edit under way, or an error, which is shown in
/// full beside a warning mark.
private struct ComposerStrip: View {
    /// Something didn't work.
    var error: String?
    /// The small label over the text. A message waiting in the queue has none.
    var kicker: String?
    var message: String?
    var leadingSystemImage: String?
    var onTap: (() -> Void)?
    /// Sends a queued message now.
    var onSendNow: (() -> Void)?
    let onDismiss: () -> Void

    var body: some View {
        HStack(spacing: DSSpacing.sm) {
            Group {
                if let onTap {
                    Button(action: onTap) { label }
                        .buttonStyle(.plain)
                } else {
                    label
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if let onSendNow {
                iconButton("arrow.up", tint: DSColor.accent, label: "Steer now", action: onSendNow)
            }
            iconButton("xmark", tint: DSColor.textSecondary, label: dismissLabel, action: onDismiss)
        }
        .padding(.vertical, DSSpacing.xs)
        .padding(.leading, DSSpacing.lg)
        .padding(.trailing, DSSpacing.sm)
        .dsGlassSurface(in: .rect(cornerRadius: DSRadius.card, style: .continuous), docked: true)
    }

    private var label: some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
            if let icon = error == nil ? leadingSystemImage : "exclamationmark.triangle" {
                DSSymbol(name: icon, size: 16, tint: error == nil ? DSColor.accent : DSColor.statusError)
            }

            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                if let kicker {
                    Text(kicker)
                        .dsSectionHeaderStyle()
                        .lineLimit(1)
                }
                if let text = error ?? message {
                    Text(text)
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textPrimary)
                        .lineSpacing(2)
                        .lineLimit(error == nil ? 2 : nil)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.vertical, DSSpacing.sm)
        .contentShape(Rectangle())
    }

    private var dismissLabel: String {
        if let kicker { return "Dismiss \(kicker.lowercased())" }
        return error == nil ? "Remove queued message" : "Dismiss error"
    }

    private func iconButton(
        _ systemName: String, tint: Color, label: String, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            DSSymbol(name: systemName, size: 13, weight: .bold, tint: tint)
                .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}
