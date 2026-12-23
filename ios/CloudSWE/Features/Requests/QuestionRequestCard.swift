import SwiftUI

/// The docked card of one question: its options with their previews, "Something else…", an optional note, and a page
/// for each part when it has several.
struct QuestionRequestCard: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let question: Question
    let model: RequestsModel

    @State private var openPreviews: Set<String> = []
    /// The field being typed into, named by its accessibility label.
    @FocusState private var typing: String?

    private var draft: QuestionDraft { model.questionDraft(for: question) }
    private var submission: RequestSubmission { model.submission(for: question.id) }
    private var isSending: Bool { submission.isSending }
    private var page: Int { draft.pageIndex }
    private var pageCount: Int { question.questions.count }
    private var item: QuestionItem { question.questions[page] }
    private var itemDraft: QuestionItemDraft { draft.items[page] }

    var body: some View {
        RequestCard(
            kicker: item.header,
            kickerSystemImage: "questionmark.circle",
            title: item.question,
            pager: .init(
                currentIndex: page, totalCount: pageCount,
                onPrevious: !isSending && page > 0 ? { edit { $0.pageIndex -= 1 } } : nil,
                onNext: !isSending && page + 1 < pageCount ? { edit { $0.pageIndex += 1 } } : nil)
        ) {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                BoundedCardScrollView(maxHeight: dynamicTypeSize.isAccessibilitySize ? 280 : 340) {
                    VStack(alignment: .leading, spacing: DSSpacing.sm) {
                        ForEach(item.options.indices, id: \.self) { option($0) }
                        somethingElseField
                        if draft.isNotesExpanded || itemDraft.notes.trimmedOrNil != nil
                            || draft.globalNote.trimmedOrNil != nil
                        {
                            notesFields
                        }
                    }
                }
                RequestCardStatus(submission: submission, isWaiting: model.isWaitingForConnection(question.id))
            }
        } footer: {
            footer
        }
        .accessibilityElement(children: .contain)
        .preference(key: DockTypingKey.self, value: typing != nil)
    }

    private func edit(_ change: (inout QuestionDraft) -> Void) {
        withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
            model.updateQuestionDraft(for: question, change)
        }
    }

    // MARK: Options

    private func option(_ index: Int) -> some View {
        let option = item.options[index]
        let isSelected = itemDraft.selectedOptionIndexes.contains(index)
        let preview = option.preview.flatMap { $0.trimmedOrNil == nil ? nil : $0 }
        let key = "\(page):\(index)"

        return QuestionOptionRow(
            option: option,
            multiSelect: item.multiSelect,
            isSelected: isSelected,
            preview: isSelected || openPreviews.contains(key) ? preview : nil,
            onSelect: { edit { $0.toggleOption(index, for: item, at: page) } },
            onTogglePreview: preview == nil || isSelected ? nil : {
                withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                    openPreviews.formSymmetricDifference([key])
                }
            }
        )
        .disabled(isSending)
        .opacity(isSending ? 0.6 : 1)
    }

    // MARK: Typed answers

    private var somethingElseField: some View {
        let isActive = itemDraft.customText.trimmedOrNil != nil
        let shape = RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
        let text = Binding {
            itemDraft.customText
        } set: { text in
            model.updateQuestionDraft(for: question) { $0.setCustomText(text, for: item, at: page) }
        }

        return VStack(alignment: .leading, spacing: DSSpacing.xs) {
            HStack(spacing: DSSpacing.sm) {
                DSSymbol(
                    name: "pencil.line", size: 15, weight: .medium, tint: isActive ? DSColor.accent : DSColor.iconMuted)
                field("Something else…", text: text, label: "Something else", lines: 4)
            }
            .padding(DSSpacing.md)
            .frame(minHeight: DSSize.fieldHeight)
            .background(isActive ? DSColor.accentSoft : DSColor.surfaceSubtle, in: shape)
            .overlay { shape.strokeBorder(isActive ? DSColor.accent : .clear, lineWidth: 1.5) }

            problem(itemDraft.answerProblem)
        }
    }

    private var notesFields: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            noteField(
                pageCount > 1 ? "Note for this question (optional)" : "Note (optional)", \.items[page].notes,
                label: "Optional note")
            problem(itemDraft.noteProblem)

            if pageCount > 1 {
                noteField(
                    "Note for all questions (optional)", \.globalNote, label: "Optional note for all questions")
                problem(QuestionItemDraft.noteProblem(draft.globalNote))
            }
        }
    }

    private func noteField(
        _ placeholder: String, _ note: WritableKeyPath<QuestionDraft, String>, label: String
    ) -> some View {
        let text = Binding {
            draft[keyPath: note]
        } set: { text in
            model.updateQuestionDraft(for: question) { $0[keyPath: note] = text }
        }
        return field(placeholder, text: text, label: label, lines: 3)
            .padding(DSSpacing.md)
            .frame(minHeight: DSSize.minTapTarget)
            .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))
    }

    private func field(_ placeholder: String, text: Binding<String>, label: String, lines: Int) -> some View {
        TextField("", text: text, prompt: Text(placeholder).foregroundStyle(DSColor.textPlaceholder), axis: .vertical)
            .font(DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .lineLimit(1...lines)
            .disabled(isSending)
            .focused($typing, equals: label)
            .accessibilityLabel(label)
    }

    @ViewBuilder
    private func problem(_ words: String?) -> some View {
        if let words {
            Text(words)
                .font(DSType.footnote)
                .foregroundStyle(DSColor.statusError)
        }
    }

    // MARK: Footer

    private var footer: some View {
        let isLastPage = page + 1 == pageCount
        let isReady = draft.allValid(for: question)

        return RequestCardFooter(
            title: (isLastPage && isReady) || pageCount == 1 ? "Answer" : "Next",
            submission: submission,
            isDisabled: !itemDraft.isValid(for: item)
        ) {
            if !isLastPage {
                edit { $0.pageIndex += 1 }
            } else if isReady {
                model.submitQuestion(question)
            } else if let missing = draft.firstUnansweredIndex(for: question) {
                edit { $0.pageIndex = missing }
            }
        } onDecline: {
            model.declineQuestion(question)
        } extra: {
            noteToggle
        }
    }

    private var noteToggle: some View {
        let hasNote = draft.globalNote.trimmedOrNil != nil || draft.items.contains { $0.notes.trimmedOrNil != nil }
        return Button {
            edit { $0.isNotesExpanded.toggle() }
        } label: {
            Image(systemName: hasNote ? "note.text" : "note.text.badge.plus")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(draft.isNotesExpanded || hasNote ? DSColor.accentText : DSColor.iconMuted)
                .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isSending)
        .opacity(isSending ? 0.45 : 1)
        .accessibilityLabel(hasNote ? "Edit note" : draft.isNotesExpanded ? "Hide note" : "Add note")
    }
}

private struct QuestionOptionRow: View {
    /// The radio or checkbox: the preview and its toggle start past it, under the option's label.
    private static let indicatorSize: CGFloat = 22

    let option: QuestionItem.Option
    let multiSelect: Bool
    let isSelected: Bool
    /// The preview while it shows.
    let preview: String?
    let onSelect: () -> Void
    /// Nil without a preview, and for a selected option, whose preview always shows.
    let onTogglePreview: (() -> Void)?

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)

        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Button(action: onSelect) {
                HStack(alignment: .top, spacing: DSSpacing.md) {
                    indicator
                        .padding(.top, DSSpacing.lineGap)

                    VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                        Text(option.label)
                            .font(DSType.bodyStrong)
                            .foregroundStyle(DSColor.textPrimary)
                        if !option.description.isEmpty { description }
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
            .accessibilityHint(multiSelect ? "Double tap to toggle" : "")

            if let onTogglePreview {
                Button(action: onTogglePreview) {
                    Label(
                        preview == nil ? "Show preview" : "Hide preview",
                        systemImage: preview == nil ? "chevron.down" : "chevron.up"
                    )
                    .font(DSType.footnoteStrong)
                    .foregroundStyle(DSColor.accentText)
                    .frame(minHeight: DSSize.minTapTarget, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.leading, Self.indicatorSize + DSSpacing.md)
                .padding(.vertical, -DSSpacing.sm)
            }

            if let preview { previewBox(preview) }
        }
        .padding(DSSpacing.md)
        .background(isSelected ? DSColor.accentSoft : DSColor.surfaceSubtle, in: shape)
        .overlay { shape.strokeBorder(isSelected ? DSColor.accent : .clear, lineWidth: 1.5) }
    }

    private func previewBox(_ preview: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
        return ScrollView(.horizontal, showsIndicators: false) {
            Text(preview)
                .font(DSType.codeSmall)
                .foregroundStyle(DSColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(DSSpacing.md)
        .background(DSColor.surface, in: shape)
        .overlay { shape.strokeBorder(DSColor.separatorSubtle, lineWidth: DSSize.hairline) }
        .padding(.leading, Self.indicatorSize + DSSpacing.md)
        .accessibilityLabel("Preview: \(preview)")
    }

    private var indicator: some View {
        let shape = RoundedRectangle(cornerRadius: multiSelect ? DSRadius.icon : Self.indicatorSize / 2, style: .continuous)
        return ZStack {
            if isSelected {
                shape.fill(DSColor.accent)
                DSSymbol(name: "checkmark", size: 11, weight: .bold, tint: DSColor.textOnAccent)
            } else {
                shape.strokeBorder(DSColor.controlTrack, lineWidth: 1.8)
            }
        }
        .frame(width: Self.indicatorSize, height: Self.indicatorSize)
        .accessibilityHidden(true)
    }

    /// With a leading "Recommended." in the accent colour.
    private var description: Text {
        let lead = option.description.hasPrefix("Recommended.") ? "Recommended." : ""
        let rest = Text(option.description.dropFirst(lead.count)).font(DSType.detail).foregroundStyle(DSColor.textSecondary)
        return Text("\(Text(lead).font(DSType.detailStrong).foregroundStyle(DSColor.accentText))\(rest)")
    }
}
