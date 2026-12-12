import PhotosUI
import SwiftUI

/// The message composer docked at the bottom of a chat and on the new-chat screen:
/// the strips above it (a waiting message, a kept draft, an edit in progress, a notice) and `DSComposerShell`.
/// The owner places it and gives it the side margins.
struct ComposerView: View {
    @Environment(Navigator.self) private var navigator
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.followLatest) private var followLatest

    let model: ComposerModel
    let context: ComposerContext
    let modelName: String
    let modelEffort: String?
    let placeholder: String?

    @State private var isPickingPhotos = false
    @State private var picked: [PhotosPickerItem] = []

    /// `modelName` and `modelEffort` are what the chip shows, such as "Opus 5.5" and "Medium". Without a
    /// `placeholder`, the box reads "Reply…", or "Steer the agent…" while the agent runs.
    init(
        model: ComposerModel, context: ComposerContext, modelName: String, modelEffort: String?, placeholder: String? = nil
    ) {
        self.model = model
        self.context = context
        self.modelName = modelName
        self.modelEffort = modelEffort
        self.placeholder = placeholder
    }

    var body: some View {
        VStack(spacing: DSSpacing.sm) {
            strips
            shell
        }
        .animation(DSMotion.adaptive(reduceMotion: reduceMotion), value: stripIDs)
        .photosPicker(
            isPresented: $isPickingPhotos, selection: $picked, maxSelectionCount: max(model.imageRoom, 1),
            selectionBehavior: .ordered, matching: .images, preferredItemEncoding: .current
        )
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            model.addImages(items.map { item in Self.source(item) })
        }
        .alert("Remove what came after?", isPresented: confirmingEdit) {
            Button("Remove and send", role: .destructive) {
                model.confirmEdit(in: context)
                followLatest()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(model.editConfirmation)
        }
    }

    // MARK: Strips

    @ViewBuilder private var strips: some View {
        ForEach(model.sending(in: context)) { sending in
            SendingLine(sending: sending)
                .transition(stripTransition)
        }
        if let notice = notice {
            DSComposerBannerStrip(error: notice) { model.notice = nil }
            .transition(stripTransition)
        }
        if model.edit != nil {
            DSComposerBannerStrip(
                kicker: "Editing an earlier message",
                leadingSystemImage: "pencil",
                onDismiss: { model.cancelEditing() }
            )
            .transition(stripTransition)
        }
        if let kept = model.kept {
            DSComposerBannerStrip(
                kicker: "Draft kept · Tap to restore", message: kept.summary,
                onTap: { model.restoreKept() },
                onDismiss: { model.discardKept() }
            )
            .accessibilityHint("Puts the kept draft back in the message box")
            .transition(stripTransition)
        }
        ForEach(model.waiting(in: context)) { input in
            Group {
                if input.mode.known == .followUp {
                    DSComposerBannerStrip(
                        queued: Self.summary(of: input),
                        onTap: { model.takeBack(input, in: context) },
                        onSendNow: { model.steerNow(input, in: context) },
                        onDismiss: { model.discard(input, in: context) }
                    )
                } else {
                    DSComposerBannerStrip(
                        kicker: "Lands at the next step", message: Self.summary(of: input),
                        onTap: { model.takeBack(input, in: context) },
                        onDismiss: { model.discard(input, in: context) }
                    )
                }
            }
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

    // MARK: Shell

    @ViewBuilder private var shell: some View {
        if let listening = model.listening {
            TimelineView(.periodic(from: listening.startedAt, by: 1)) { _ in
                shell(
                    mode: .listening(
                        elapsed: listening.elapsed(at: model.now()), levels: wave(listening.levels),
                        first: listening.heard - ComposerListening.bars))
            }
        } else {
            shell(mode: .text)
        }
    }

    private func shell(mode: DSComposerMode) -> some View {
        DSComposerShell(
            text: text,
            placeholder: placeholder ?? model.placeholder(in: context),
            modelName: modelName,
            modelEffort: modelEffort,
            attachments: attachments,
            mode: mode,
            trailingAction: model.trailingAction(in: context),
            onAdd: addPhotos,
            onModelTap: { navigator.present(.modelPicker) },
            onVoiceTap: { model.startListening() },
            onTrailingAction: {
                let sends = model.trailingAction(in: context) == .sendEnabled && model.edit == nil
                model.tapTrailing(in: context)
                if sends { followLatest() }
            },
            sendChoices: sendChoices,
            onRemoveAttachment: { model.removeImage(AttachmentID($0)) },
            onCancelVoice: { model.cancelListening() },
            onConfirmVoice: { Task { await model.finishListening() } }
        )
        // While a new chat takes the message, nothing in the box can be changed.
        .disabled(model.isSubmitting)
    }

    /// What holding Send offers while a tap would steer: steer now, or wait for the end of the turn.
    private var sendChoices: [DSComposerSendChoice] {
        guard model.offersSendChoice(in: context) else { return [] }
        return [
            DSComposerSendChoice(title: "Steer now", subtitle: "Lands at the agent's next step") {
                model.send(in: context)
                followLatest()
            },
            DSComposerSendChoice(title: "Queue", subtitle: "Runs after this turn") {
                model.send(in: context, queueing: true)
                followLatest()
            },
        ]
    }

    /// While listening the box shows what was heard and can't be typed in.
    private var text: Binding<String> {
        Binding(
            get: { model.listening?.fullText ?? model.text },
            set: { if model.listening == nil { model.text = $0 } }
        )
    }

    private var attachments: [DSComposerAttachment] {
        model.images.enumerated().map { index, image in
            let label = image.state == .failed ? "Image \(index + 1), couldn't be read" : "Image \(index + 1)"
            return DSComposerAttachment(
                id: image.id.rawValue, label: label, image: image.thumbnail.map { Image(uiImage: $0) })
        }
    }

    /// Flat bars for the time before listening began, then the bars heard: the newest is at the right edge.
    private func wave(_ levels: [Double]) -> [CGFloat] {
        let quiet = Array(repeating: CGFloat(0), count: max(0, ComposerListening.bars - levels.count))
        return quiet + levels.map { CGFloat($0) }
    }

    private var confirmingEdit: Binding<Bool> {
        Binding(get: { model.isConfirmingEdit }, set: { model.isConfirmingEdit = $0 })
    }

    private func addPhotos() {
        if model.imageRoom > 0 { isPickingPhotos = true }
    }

    private static func source(_ item: PhotosPickerItem) -> ComposerImageSource {
        {
            guard let data = try await item.loadTransferable(type: Data.self) else { throw ComposerImageError.unreadable }
            return data
        }
    }

    private static func summary(of input: PendingInput) -> String {
        ComposerDraft(
            text: input.text,
            images: input.attachments.map { ComposerImage(id: $0, state: .loading) }
        ).summary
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
