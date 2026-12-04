import SwiftUI

/// 18b Compare: chooses branch changes against a ref, uncommitted work, or one commit from `gitRefs`.
struct CompareSheet: View {
    private enum Page {
        case overview
        case commits
    }

    let model: ChangesModel
    let onDismiss: (() -> Void)?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @State private var draftScope: ChangesQuery.Scope
    @State private var rememberedBase: String?
    @State private var page: Page = .overview
    @State private var refQuery = ""
    @State private var commitQuery = ""
    @State private var headerHeight: CGFloat = 48
    @State private var bodyHeight: CGFloat = 420

    init(model: ChangesModel, onDismiss: (() -> Void)? = nil) {
        self.model = model
        self.onDismiss = onDismiss
        let base = model.resolvedBaseRef
        _rememberedBase = State(initialValue: base)
        switch model.scope {
        case .branch(let explicitBase):
            _draftScope = State(initialValue: .branch(base: explicitBase ?? base))
        case .uncommitted, .commit:
            _draftScope = State(initialValue: model.scope)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            header
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { headerHeight = $0 }

            ScrollView {
                Group {
                    switch page {
                    case .overview:
                        overviewContent
                    case .commits:
                        commitsContent
                    }
                }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.bottom, DSSpacing.xxl)
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { bodyHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .padding(.top, DSSpacing.xl)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(DSColor.background)
        .presentationDetents([.height(fittedHeight), .large])
        .presentationDragIndicator(.visible)
        .accessibilityAddTraits(.isModal)
        .task { await model.loadRefsIfNeeded() }
        .onChange(of: model.refs?.defaultBase) { _, newDefault in
            if rememberedBase == nil {
                rememberedBase = newDefault
            }
            if case .branch(nil) = draftScope, let newDefault {
                draftScope = .branch(base: newDefault)
            }
        }
    }

    private var fittedHeight: CGFloat {
        min(max(DSSpacing.xl + headerHeight + bodyHeight + DSSpacing.md, 320), 680)
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: DSSpacing.sm) {
            if page == .commits {
                DSGlassCircleButton(.back, appearance: .muted) {
                    withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                        page = .overview
                    }
                }
            } else {
                Color.clear
                    .frame(width: DSSize.circleButton, height: DSSize.circleButton)
            }

            Text(page == .commits ? "Commit" : "Compare")
                .font(DSType.rowTitleSemibold)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(1)
                .frame(maxWidth: .infinity)
                .accessibilityAddTraits(.isHeader)

            DSGlassCircleButton(.checkmark, appearance: .muted, accessibilityLabel: "Apply comparison") {
                applyAndDismiss()
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.bottom, DSSpacing.xs)
    }

    // MARK: Overview

    private var overviewContent: some View {
        VStack(alignment: .leading, spacing: 0) {
            sectionTitle("Show")
                .padding(.top, DSSpacing.sm)

            DSGroupedCard {
                scopeRow(
                    title: "Changes on this branch",
                    isSelected: isBranchSelected,
                    showsChevron: false
                ) {
                    draftScope = .branch(base: rememberedBase ?? model.refs?.defaultBase)
                }

                separator

                scopeRow(
                    title: "Uncommitted",
                    isSelected: isUncommittedSelected,
                    showsChevron: false
                ) {
                    draftScope = .uncommitted
                }

                separator

                scopeRow(
                    title: "A commit",
                    trailingDetail: selectedCommitSHA.map(ChangesFormatting.shortSHA),
                    isSelected: selectedCommitSHA != nil,
                    showsChevron: true
                ) {
                    withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                        page = .commits
                    }
                }
            }

            if isBranchSelected {
                sectionTitle("Against")
                    .padding(.top, 22)

                refsCard
            }
        }
    }

    private var refsCard: some View {
        DSGroupedCard {
            searchFieldRow(placeholder: "Search refs", text: $refQuery)

            if model.isLoadingRefs && model.refs == nil {
                separator
                loadingRow("Loading refs")
            } else if let error = model.refsError, model.refs == nil {
                separator
                refsErrorRow(error)
            } else {
                let filtered = ChangesFormatting.filterRefs(model.refs?.refs ?? [], query: refQuery)
                if filtered.isEmpty {
                    separator
                    emptyRow(refQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "No branches found" : "No matching refs")
                } else {
                    ForEach(filtered) { ref in
                        separator
                        refRow(ref)
                    }
                }
            }
        }
    }

    // MARK: Commits

    private var commitsContent: some View {
        VStack(alignment: .leading, spacing: 0) {
            sectionTitle("Commits")
                .padding(.top, DSSpacing.sm)

            DSGroupedCard {
                searchFieldRow(placeholder: "Search commits", text: $commitQuery)

                if model.isLoadingRefs && model.refs == nil {
                    separator
                    loadingRow("Loading commits")
                } else if let error = model.refsError, model.refs == nil {
                    separator
                    refsErrorRow(error)
                } else {
                    let filtered = ChangesFormatting.filterCommits(model.refs?.commits ?? [], query: commitQuery)
                    if filtered.isEmpty {
                        separator
                        emptyRow(commitQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "No commits found" : "No matching commits")
                    } else {
                        ForEach(filtered) { commit in
                            separator
                            commitRow(commit)
                        }
                    }
                }
            }
        }
    }

    // MARK: Rows

    private func sectionTitle(_ title: String) -> some View {
        Text(title)
            .dsSectionHeaderStyle()
            .padding(.horizontal, DSSpacing.lg)
            .padding(.bottom, DSSpacing.sm)
            .accessibilityAddTraits(.isHeader)
    }

    private func scopeRow(
        title: String,
        trailingDetail: String? = nil,
        isSelected: Bool,
        showsChevron: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.ms) {
                Text(title)
                    .font(isSelected ? DSType.bodySemibold : DSType.body)
                    .foregroundStyle(DSColor.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if let trailingDetail {
                    Text(trailingDetail)
                        .font(DSType.monoCode)
                        .foregroundStyle(DSColor.textSecondary)
                }

                if showsChevron {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(DSColor.chevron)
                        .accessibilityHidden(true)
                } else if isSelected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(DSColor.accent)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, DSSpacing.lg)
            .padding(.vertical, DSSpacing.md)
            .frame(minHeight: DSSize.menuRowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
    }

    private func searchFieldRow(placeholder: String, text: Binding<String>) -> some View {
        HStack(spacing: DSSpacing.sm) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(DSColor.textTertiary)
                .accessibilityHidden(true)

            TextField(
                "",
                text: text,
                prompt: Text(placeholder).foregroundStyle(DSColor.textTertiary)
            )
            .font(DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.search)

            if !text.wrappedValue.isEmpty {
                Button {
                    text.wrappedValue = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(DSColor.iconMuted)
                        .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, DSSpacing.lg)
        .frame(minHeight: DSSize.menuRowHeight)
    }

    private func refRow(_ ref: GitRefs.Ref) -> some View {
        let isSelected = selectedBranchBase == ref.name
        let source = ChangesFormatting.refSourceLabel(remote: ref.remote)

        return Button {
            rememberedBase = ref.name
            draftScope = .branch(base: ref.name)
        } label: {
            HStack(spacing: DSSpacing.ms) {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(ref.name)
                            .font(isSelected ? DSType.monoRow : DSType.monoBody)
                            .foregroundStyle(DSColor.textPrimary)
                        Text(source)
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.textSecondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Text(ref.name)
                        .font(isSelected ? DSType.monoRow : DSType.monoBody)
                        .foregroundStyle(DSColor.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    Text(source)
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textSecondary)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)

                    Spacer(minLength: DSSpacing.xs)
                }

                if isSelected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(DSColor.accent)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, DSSpacing.lg)
            .padding(.vertical, DSSpacing.md)
            .frame(minHeight: DSSize.menuRowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(ref.name), \(source)")
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
    }

    private func commitRow(_ commit: GitRefs.Commit) -> some View {
        let isSelected = selectedCommitSHA == commit.sha
        let short = ChangesFormatting.shortSHA(commit.sha)

        return Button {
            draftScope = .commit(sha: commit.sha)
        } label: {
            HStack(spacing: DSSpacing.ms) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(commit.subject)
                        .font(isSelected ? DSType.bodySemibold : DSType.body)
                        .foregroundStyle(DSColor.textPrimary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    HStack(spacing: DSSpacing.xs) {
                        Text(short)
                            .font(DSType.monoSmall)
                            .foregroundStyle(DSColor.textSecondary)
                        Text("\u{00B7} \(commit.author)")
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.textSecondary)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if isSelected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(DSColor.accent)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, DSSpacing.lg)
            .padding(.vertical, DSSpacing.md)
            .frame(minHeight: DSSize.settingsRowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(commit.subject), \(short), \(commit.author)")
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
    }

    private func loadingRow(_ label: String) -> some View {
        HStack {
            Spacer()
            ProgressView()
                .tint(DSColor.accent)
                .accessibilityLabel(label)
            Spacer()
        }
        .frame(minHeight: DSSize.settingsRowHeight)
    }

    private func emptyRow(_ title: String) -> some View {
        Text(title)
            .font(DSType.subheadline)
            .foregroundStyle(DSColor.textSecondary)
            .frame(maxWidth: .infinity, minHeight: DSSize.menuRowHeight, alignment: .leading)
            .padding(.horizontal, DSSpacing.lg)
    }

    private func refsErrorRow(_ error: ServiceError) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Text(ChangesFormatting.refsFailureMessage(error))
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)

            DSSecondaryButton("Try again", style: .outlined) {
                Task { await model.reloadRefs() }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, DSSpacing.lg)
        .padding(.vertical, DSSpacing.md)
    }

    private var separator: some View {
        Rectangle()
            .fill(DSColor.separatorSubtle)
            .frame(height: DSSize.hairline)
            .padding(.horizontal, DSSpacing.lg)
    }

    // MARK: Selection helpers

    private var isBranchSelected: Bool {
        if case .branch = draftScope { true } else { false }
    }

    private var isUncommittedSelected: Bool {
        draftScope == .uncommitted
    }

    private var selectedBranchBase: String? {
        if case .branch(let base) = draftScope {
            return base ?? model.refs?.defaultBase
        }
        return nil
    }

    private var selectedCommitSHA: String? {
        if case .commit(let sha) = draftScope { sha } else { nil }
    }

    private func applyAndDismiss() {
        model.selectScope(draftScope)
        if let onDismiss {
            onDismiss()
        } else {
            dismiss()
        }
    }
}
