import SwiftUI

/// 07b: the three models and how hard the model thinks. It changes the binding as each is tapped; whoever presents it
/// decides what the choice belongs to (the default model, or a chat's).
struct ModelPickerSheet: View {
    @Binding var choice: ModelChoice

    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// The sheet opens as tall as its content, as the board draws it.
    @State private var contentHeight: CGFloat = 360

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header
                models
                DSSectionHeader("Thinking", alignment: .flush)
                    .padding(.top, DSSpacing.sectionGap)
                    .padding(.bottom, DSSpacing.sm)
                efforts
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.xl)
            .padding(.bottom, DSSpacing.lg)
            .onGeometryChange(for: CGFloat.self, of: \.size.height) { contentHeight = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(DSColor.background.ignoresSafeArea())
        .presentationDetents([.height(contentHeight)])
        .presentationDragIndicator(.visible)
    }

    private var header: some View {
        DSSheetHeader(title: "Model", showsGrabber: false) {
            EmptyView()
        } trailing: {
            DSGlassCircleButton(.checkmark, appearance: .muted) { dismiss() }
        }
        .padding(.bottom, DSSpacing.sm)
    }

    private var models: some View {
        DSGroupedCard {
            ForEach(ModelID.allCases) { id in
                Button {
                    choice.id = id
                } label: {
                    DSSettingsRow(
                        title: id.displayName, showsChevron: false, isSelected: choice.id == id,
                        showsSeparator: id != ModelID.allCases.last)
                }
                .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
            }
        }
    }

    /// The system's segmented control; five segments can't hold their names at accessibility sizes, so rows do.
    @ViewBuilder private var efforts: some View {
        if dynamicTypeSize.isAccessibilitySize {
            DSGroupedCard {
                ForEach(ThinkingEffort.allCases) { effort in
                    Button {
                        choice.effort = effort
                    } label: {
                        DSSettingsRow(
                            title: effort.pickerName, showsChevron: false, isSelected: choice.effort == effort,
                            showsSeparator: effort != ThinkingEffort.allCases.last)
                    }
                    .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
                }
            }
        } else {
            Picker("Thinking", selection: $choice.effort) {
                ForEach(ThinkingEffort.allCases) { effort in
                    Text(effort.pickerName).tag(ThinkingEffort?.some(effort))
                }
            }
            .pickerStyle(.segmented)
            .controlSize(.large)
            .frame(minHeight: DSSize.minTapTarget)
        }
    }
}

/// The picker for the default model, which Settings and New chat both show.
struct DefaultModelPickerSheet: View {
    @DefaultModelChoice private var choice

    var body: some View {
        ModelPickerSheet(choice: $choice)
    }
}

private extension ThinkingEffort {
    /// The board's short name, so five fit across the control.
    var pickerName: String {
        self == .xhigh ? "X High" : displayName
    }
}
