import SwiftUI

/// Docked question card (`10 Chat question`), built on `DSDockedRequestCard`. Supports single- and multi-select
/// options, option previews, "Something else…" free text, optional notes, multi-question paging, and decline.
struct QuestionRequestCard: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let question: Question
    let model: RequestsModel

    @State private var expandedPreviewOptions: Set<String> = []
    /// The field being typed into, named by its accessibility label.
    @FocusState private var typing: String?

    var body: some View {
        let draft = model.questionDraft(for: question)
        let submission = model.submission(for: question.id)
        let isSending = submission.isSending
        let itemIndex = min(draft.pageIndex, max(0, question.questions.count - 1))

        if question.questions.indices.contains(itemIndex) {
            let currentItem = question.questions[itemIndex]
            let itemDraft = draft.items.indices.contains(itemIndex) ? draft.items[itemIndex] : QuestionItemDraft()

            DSDockedRequestCard(
                kicker: currentItem.header,
                kickerSystemImage: "questionmark.circle",
                title: currentItem.question,
                pager: question.questions.count > 1
                    ? .init(
                        currentIndex: draft.pageIndex,
                        totalCount: question.questions.count,
                        onPrevious: (!isSending && draft.pageIndex > 0) ? { movePage(by: -1) } : nil,
                        onNext: (!isSending && draft.pageIndex + 1 < question.questions.count) ? { movePage(by: 1) } : nil
                    )
                    : nil
            ) {
                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    BoundedCardScrollView(maxHeight: dynamicTypeSize.isAccessibilitySize ? 280 : 340) {
                        VStack(alignment: .leading, spacing: DSSpacing.sm) {
                            optionsList(item: currentItem, itemIndex: itemIndex, itemDraft: itemDraft, isSending: isSending)
                            somethingElseField(item: currentItem, itemIndex: itemIndex, itemDraft: itemDraft, isSending: isSending)
                            if draft.isNotesExpanded || hasNotesText(draft: draft, itemDraft: itemDraft) {
                                notesFields(itemIndex: itemIndex, itemDraft: itemDraft, draft: draft, isSending: isSending)
                            }
                        }
                    }

                    if model.isWaitingForConnection(question.id) {
                        DSBannerCard("No connection. Sending again…", style: .compact(systemImage: "wifi.slash"))
                    }

                    if let errorMessage = submission.errorMessage {
                        DSBannerCard(errorMessage, style: .error(systemImage: "exclamationmark.triangle"))
                    }
                }
            } footer: {
                footer(draft: draft, currentItem: currentItem, itemDraft: itemDraft, submission: submission)
            }
            .accessibilityElement(children: .contain)
            .preference(key: DockTypingKey.self, value: typing != nil)
        }
    }

    // MARK: - Pager

    private func movePage(by delta: Int) {
        withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
            model.updateQuestionDraft(for: question) { draft in
                let next = draft.pageIndex + delta
                draft.pageIndex = min(max(0, next), max(0, question.questions.count - 1))
            }
        }
    }

    // MARK: - Options

    @ViewBuilder
    private func optionsList(
        item: QuestionItem,
        itemIndex: Int,
        itemDraft: QuestionItemDraft,
        isSending: Bool
    ) -> some View {
        ForEach(Array(item.options.enumerated()), id: \.offset) { optionIndex, option in
            let isSelected = itemDraft.selectedOptionIndexes.contains(optionIndex)
            let previewKey = "\(itemIndex):\(optionIndex)"
            let hasPreview = option.preview.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
            let showsPreview = hasPreview && (isSelected || expandedPreviewOptions.contains(previewKey))

            QuestionOptionRow(
                option: option,
                multiSelect: item.multiSelect,
                isSelected: isSelected,
                showsPreview: showsPreview,
                isDisabled: isSending,
                onSelect: {
                    withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                        model.updateQuestionDraft(for: question) { draft in
                            draft.toggleOption(optionIndex, for: item, at: itemIndex)
                        }
                    }
                },
                onTogglePreview: hasPreview ? {
                    withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                        if expandedPreviewOptions.contains(previewKey) {
                            expandedPreviewOptions.remove(previewKey)
                        } else {
                            expandedPreviewOptions.insert(previewKey)
                        }
                    }
                } : nil
            )
        }
    }

    // MARK: - Something else…

    private func somethingElseField(
        item: QuestionItem,
        itemIndex: Int,
        itemDraft: QuestionItemDraft,
        isSending: Bool
    ) -> some View {
        let isActive = itemDraft.trimmedCustomText != nil
        let binding = Binding<String>(
            get: { model.questionDraft(for: question).items[itemIndex].customText },
            set: { newValue in
                model.updateQuestionDraft(for: question) { draft in
                    draft.setCustomText(newValue, for: item, at: itemIndex)
                }
            }
        )

        return VStack(alignment: .leading, spacing: DSSpacing.xs) {
            HStack(alignment: .center, spacing: DSSpacing.sm) {
                Image(systemName: "pencil.line")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(isActive ? DSColor.accent : DSColor.iconMuted)
                    .accessibilityHidden(true)

                TextField(
                    "",
                    text: binding,
                    prompt: Text("Something else…").foregroundStyle(DSColor.textPlaceholder),
                    axis: .vertical
                )
                    .font(DSType.body)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(1...4)
                    .disabled(isSending)
                    .focused($typing, equals: "Something else")
                    .accessibilityLabel("Something else")
            }
            .padding(.horizontal, DSSpacing.md)
            .padding(.vertical, DSSpacing.md)
            .frame(minHeight: DSSize.fieldHeight)
            .background(
                isActive ? DSColor.accentSoft : DSColor.surfaceSubtle,
                in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                    .strokeBorder(isActive ? DSColor.accent : .clear, lineWidth: 1.5)
            }

            if itemDraft.customText.utf16.count > QuestionLimits.answer {
                Text("Answer must be \(QuestionLimits.answer) characters or fewer.")
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusError)
            }
        }
    }

    // MARK: - Optional Notes

    private func hasNotesText(draft: QuestionDraft, itemDraft: QuestionItemDraft) -> Bool {
        itemDraft.trimmedNotes != nil || !draft.globalNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func notesFields(
        itemIndex: Int,
        itemDraft: QuestionItemDraft,
        draft: QuestionDraft,
        isSending: Bool
    ) -> some View {
        let noteBinding = Binding<String>(
            get: { model.questionDraft(for: question).items[itemIndex].notes },
            set: { newValue in
                model.updateQuestionDraft(for: question) { draft in
                    draft.items[itemIndex].notes = newValue
                }
            }
        )

        let globalBinding = Binding<String>(
            get: { model.questionDraft(for: question).globalNote },
            set: { newValue in
                model.updateQuestionDraft(for: question) { draft in
                    draft.globalNote = newValue
                }
            }
        )

        return VStack(alignment: .leading, spacing: DSSpacing.sm) {
            noteField(
                placeholder: question.questions.count > 1 ? "Note for this question (optional)" : "Note (optional)",
                text: noteBinding,
                accessibilityLabel: "Optional note",
                isDisabled: isSending
            )

            if itemDraft.notes.utf16.count > QuestionLimits.note {
                Text("Note must be \(QuestionLimits.note) characters or fewer.")
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusError)
            }

            if question.questions.count > 1 {
                noteField(
                    placeholder: "Note for all questions (optional)",
                    text: globalBinding,
                    accessibilityLabel: "Optional note for all questions",
                    isDisabled: isSending
                )

                if draft.globalNote.utf16.count > QuestionLimits.note {
                    Text("Note must be \(QuestionLimits.note) characters or fewer.")
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.statusError)
                }
            }
        }
    }

    private func noteField(
        placeholder: String,
        text: Binding<String>,
        accessibilityLabel: String,
        isDisabled: Bool
    ) -> some View {
        TextField("", text: text, prompt: Text(placeholder).foregroundStyle(DSColor.textPlaceholder), axis: .vertical)
            .font(DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .lineLimit(1...3)
            .disabled(isDisabled)
            .focused($typing, equals: accessibilityLabel)
            .padding(.horizontal, DSSpacing.md)
            .padding(.vertical, DSSpacing.md)
            .frame(minHeight: DSSize.minTapTarget)
            .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))
            .accessibilityLabel(accessibilityLabel)
    }

    // MARK: - Footer

    @ViewBuilder
    private func footer(
        draft: QuestionDraft,
        currentItem: QuestionItem,
        itemDraft: QuestionItemDraft,
        submission: RequestSubmission
    ) -> some View {
        let isSending = submission.isSending
        let isDeclining = submission == .sending(.decline)
        let isSubmittingAnswer = submission == .sending(.answer)
        let isLastPage = draft.pageIndex + 1 >= question.questions.count
        let currentValid = itemDraft.isValid(for: currentItem)
        let allValid = draft.allValid(for: question)

        let primaryTitle = (isLastPage && allValid) || (question.questions.count == 1) ? "Answer" : "Next"
        let primaryDisabled = isSending || !currentValid
        let primaryAction: () -> Void = {
            if isLastPage && allValid {
                model.submitQuestion(question)
            } else if !isLastPage {
                movePage(by: 1)
            } else if let missing = draft.firstUnansweredIndex(for: question) {
                withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                    model.updateQuestionDraft(for: question) { $0.pageIndex = missing }
                }
            }
        }

        let hasAnyNote = draft.items.contains { $0.trimmedNotes != nil }
            || !draft.globalNote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                DSPrimaryButton(
                    primaryTitle,
                    style: .accent,
                    size: .regular,
                    fullWidth: true,
                    isLoading: isSubmittingAnswer,
                    isDisabled: primaryDisabled,
                    action: primaryAction
                )
                HStack(spacing: DSSpacing.sm) {
                    declineButton(isSending: isSending, isDeclining: isDeclining)
                    Spacer(minLength: DSSpacing.sm)
                    noteToggleButton(isExpanded: draft.isNotesExpanded, hasAnyNote: hasAnyNote, isDisabled: isSending)
                }
            }
        } else {
            HStack(spacing: DSSpacing.sm) {
                declineButton(isSending: isSending, isDeclining: isDeclining)
                noteToggleButton(isExpanded: draft.isNotesExpanded, hasAnyNote: hasAnyNote, isDisabled: isSending)
                Spacer(minLength: DSSpacing.sm)
                DSPrimaryButton(
                    primaryTitle,
                    style: .accent,
                    size: .regular,
                    isLoading: isSubmittingAnswer,
                    isDisabled: primaryDisabled,
                    action: primaryAction
                )
            }
        }
    }

    @ViewBuilder
    private func declineButton(isSending: Bool, isDeclining: Bool) -> some View {
        if isDeclining {
            HStack(spacing: DSSpacing.sm) {
                ProgressView()
                    .tint(DSColor.textSecondary)
                Text("Declining…")
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
            }
            .frame(minHeight: DSSize.minTapTarget)
            .padding(.horizontal, DSSpacing.sm)
        } else {
            DSSecondaryButton("Decline", style: .plain, isDisabled: isSending) {
                model.declineQuestion(question)
            }
        }
    }

    private func noteToggleButton(isExpanded: Bool, hasAnyNote: Bool, isDisabled: Bool) -> some View {
        Button {
            withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                model.updateQuestionDraft(for: question) { $0.isNotesExpanded.toggle() }
            }
        } label: {
            Image(systemName: hasAnyNote ? "note.text" : "note.text.badge.plus")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle((isExpanded || hasAnyNote) ? DSColor.accentText : DSColor.iconMuted)
                .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.45 : 1)
        .accessibilityLabel(hasAnyNote ? "Edit note" : (isExpanded ? "Hide note" : "Add note"))
    }
}

// MARK: - Option Row

private struct QuestionOptionRow: View {
    /// The radio or checkbox: the preview and its toggle start past it, under the option's label.
    private static let indicatorSize: CGFloat = 22

    let option: QuestionItem.Option
    let multiSelect: Bool
    let isSelected: Bool
    let showsPreview: Bool
    let isDisabled: Bool
    let onSelect: () -> Void
    let onTogglePreview: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Button(action: onSelect) {
                HStack(alignment: .top, spacing: DSSpacing.md) {
                    indicator
                        .padding(.top, DSSpacing.lineGap)

                    VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                        Text(option.label)
                            .font(DSType.bodyStrong)
                            .foregroundStyle(DSColor.textPrimary)
                            .fixedSize(horizontal: false, vertical: true)

                        if !option.description.isEmpty {
                            Text(formattedDescription(option.description))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isDisabled)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
            .accessibilityHint(multiSelect ? "Double tap to toggle" : "")

            if let onTogglePreview, !isSelected {
                Button(action: onTogglePreview) {
                    Label(
                        showsPreview ? "Hide preview" : "Show preview",
                        systemImage: showsPreview ? "chevron.up" : "chevron.down"
                    )
                    .font(DSType.footnoteStrong)
                    .foregroundStyle(DSColor.accentText)
                    .frame(minHeight: DSSize.minTapTarget, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isDisabled)
                .padding(.leading, Self.indicatorSize + DSSpacing.md)
                .padding(.vertical, -DSSpacing.sm)
            }

            if showsPreview, let preview = option.preview {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(preview)
                        .font(DSType.codeSmall)
                        .foregroundStyle(DSColor.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(DSSpacing.md)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    DSColor.surface,
                    in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
                )
                .overlay {
                    RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
                        .strokeBorder(DSColor.separatorSubtle, lineWidth: DSSize.hairline)
                }
                .padding(.leading, Self.indicatorSize + DSSpacing.md)
                .accessibilityLabel("Preview: \(preview)")
            }
        }
        .padding(.vertical, DSSpacing.md)
        .padding(.horizontal, DSSpacing.md)
        .background(
            isSelected ? DSColor.accentSoft : DSColor.surfaceSubtle,
            in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
        )
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                .strokeBorder(isSelected ? DSColor.accent : .clear, lineWidth: 1.5)
        }
        .opacity(isDisabled ? 0.6 : 1)
    }

    private var indicator: some View {
        let shape = RoundedRectangle(cornerRadius: multiSelect ? DSRadius.icon : Self.indicatorSize / 2, style: .continuous)
        return ZStack {
            if isSelected {
                shape.fill(DSColor.accent)
                Image(systemName: "checkmark")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(DSColor.textOnAccent)
            } else {
                shape.strokeBorder(DSColor.controlTrack, lineWidth: 1.8)
            }
        }
        .frame(width: Self.indicatorSize, height: Self.indicatorSize)
        .accessibilityHidden(true)
    }

    /// Highlights a leading "Recommended." label in the accent colour, matching `10 Chat question`.
    private func formattedDescription(_ text: String) -> AttributedString {
        let prefix = "Recommended."
        if text.hasPrefix(prefix) {
            var lead = AttributedString(prefix)
            lead.font = DSType.detailStrong
            lead.foregroundColor = DSColor.accentText

            var rest = AttributedString(String(text.dropFirst(prefix.count)))
            rest.font = DSType.detail
            rest.foregroundColor = DSColor.textSecondary

            return lead + rest
        }

        var plain = AttributedString(text)
        plain.font = DSType.detail
        plain.foregroundColor = DSColor.textSecondary
        return plain
    }
}
