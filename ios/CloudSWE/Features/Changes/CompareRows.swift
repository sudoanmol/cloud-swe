import SwiftUI

// The pieces of the Compare sheet's cards: tighter than the settings rows, as 18b draws them.

struct CompareCard<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        DSGroupedCard {
            VStack(spacing: 0) {
                content
            }
            .padding(.horizontal, DSSpacing.lg)
        }
    }
}

struct CompareSeparator: View {
    var body: some View {
        Rectangle()
            .fill(DSColor.separatorSubtle)
            .frame(height: DSSize.hairline)
    }
}

/// A row that is one choice: a checkmark when it is the chosen one, a chevron when it opens a list.
struct CompareRow<Label: View>: View {
    let isSelected: Bool
    var opensPage = false
    let action: () -> Void
    @ViewBuilder let label: Label

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.ms) {
                label
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if isSelected {
                    Image(systemName: "checkmark")
                        .font(DSType.rowTitleSemibold)
                        .foregroundStyle(DSColor.accent)
                        .accessibilityHidden(true)
                }
                if opensPage {
                    Image(systemName: "chevron.right")
                        .font(DSType.footnoteSemibold)
                        .foregroundStyle(DSColor.chevron)
                        .accessibilityHidden(true)
                }
            }
            .padding(.vertical, DSSpacing.sm)
            .frame(minHeight: DSSize.menuRowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

struct CompareSearchRow: View {
    let prompt: String
    @Binding var text: String

    var body: some View {
        HStack(spacing: DSSpacing.sm) {
            Image(systemName: "magnifyingglass")
                .font(DSType.body)
                .foregroundStyle(DSColor.textTertiary)
                .accessibilityHidden(true)
            TextField(prompt, text: $text, prompt: Text(prompt).foregroundStyle(DSColor.textTertiary))
                .font(DSType.body)
                .foregroundStyle(DSColor.textPrimary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
            if !text.isEmpty {
                Button {
                    text = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(DSType.body)
                        .foregroundStyle(DSColor.iconMuted)
                        .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .frame(minHeight: DSSize.menuRowHeight)
    }
}
