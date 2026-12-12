import SwiftUI

/// The totals, the button that folds every file, and the diff in the code viewer's own look.
struct ChangesDiff: View {
    @Bindable var model: ChangesModel
    let changes: Changes
    @State private var isDrawn = false

    var body: some View {
        // The diff scrolls inside its web view, so this scroll view is exactly as tall as the space: it is here for
        // pull to refresh.
        GeometryReader { space in
            ScrollView {
                VStack(spacing: 0) {
                    summary
                    CodeDiffView(
                        files: changes.files.map(CodeDiffFile.init),
                        collapsed: $model.collapsed,
                        footer: ChangesFormatting.truncationNote(changes),
                        strings: ChangesFormatting.diffStrings
                    ) {
                        isDrawn = true
                    }
                    .overlay {
                        if !isDrawn {
                            ProgressView()
                                .accessibilityLabel("Loading the diff")
                        }
                    }
                }
                .frame(height: space.size.height)
            }
            .refreshable { await model.refresh() }
        }
        // To the bottom of the screen: the viewer's page leaves room for the home indicator under its last line.
        .ignoresSafeArea(.container, edges: .bottom)
    }

    private var summary: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DSSpacing.sm) {
                totals
                Spacer(minLength: DSSpacing.sm)
                foldButton
            }
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                totals
                foldButton
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, DSSpacing.sm)
        }
        .frame(minHeight: DSSize.dropdownChipHeight)
        .padding(.horizontal, DSSpacing.contentMargin)
    }

    /// On one line, or the line counts under the file count when large text leaves no room for both.
    private var totals: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DSSpacing.md) {
                fileCount
                lineCounts
            }
            VStack(alignment: .leading, spacing: DSSpacing.xxs) {
                fileCount
                lineCounts
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var fileCount: some View {
        Text("^[\(changes.totals.files) file](inflect: true)")
            .font(DSType.footnote)
            .foregroundStyle(DSColor.textSecondary)
    }

    private var lineCounts: some View {
        DSDiffCountLabel(additions: changes.totals.added, deletions: changes.totals.removed)
    }

    @ViewBuilder private var foldButton: some View {
        if model.canFold {
            Button {
                model.toggleAll()
            } label: {
                Text(model.isAllFolded ? "Expand all" : "Collapse all")
                    .font(DSType.footnoteStrong)
                    .foregroundStyle(DSColor.textSecondary)
                    .frame(minHeight: DSSize.minTapTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(DSPressButtonStyle())
            // The tap target reaches past the row, which stays as tall as the board draws it.
            .padding(.vertical, -DSSpacing.xxs)
        }
    }
}
