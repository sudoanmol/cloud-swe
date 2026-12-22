import SwiftUI

/// The models the server offers, under their providers, and how hard the chosen one thinks. A provider without a key
/// shows the way to add one instead of models that can't run. It changes the binding as each is tapped; whoever
/// presents it decides what the choice belongs to (the default model, or a chat's).
struct ModelPickerSheet: View {
    /// Nil shows nothing picked: a chat whose session hasn't arrived, or on a provider this app doesn't know.
    @Binding var choice: ModelChoice?
    let catalogue: ModelCatalogue
    let keys: ModelKeyStore

    @Environment(Navigator.self) private var navigator
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// The sheet opens as tall as its content.
    @State private var contentHeight: CGFloat = 360

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DSSpacing.sectionGap) {
                header
                switch catalogue.answer {
                case .loading:
                    ProgressView()
                        .tint(DSColor.accent)
                        .frame(maxWidth: .infinity, minHeight: DSSize.buttonLarge)
                        .accessibilityLabel("Loading models")
                case .failed(let error):
                    failed(error)
                case .loaded:
                    ForEach(catalogue.groups) { group(of: $0) }
                    if let choice, !catalogue.efforts(for: choice).isEmpty { thinking(choice) }
                }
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
        .task { await catalogue.refresh() }
        .task { await keys.refresh() }
    }

    private var header: some View {
        DSSheetHeader(title: "Model", showsGrabber: false) {
            EmptyView()
        } trailing: {
            DSGlassCircleButton(.checkmark, appearance: .muted) { dismiss() }
        }
    }

    private func failed(_ error: ServiceError) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            DSBannerCard(error.settingsMessage, style: .error(systemImage: "exclamationmark.triangle"))
            DSSecondaryButton("Try again", style: .outlined) {
                Task { await catalogue.refresh() }
            }
        }
    }

    private func group(of group: ModelCatalogue.Group) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSSectionHeader(group.provider.displayName, alignment: .flush)
            DSGroupedCard {
                if keys.needsKey(group.provider) {
                    Button {
                        navigator.open(.apiKey(group.provider))
                    } label: {
                        DSSettingsRow(title: "Add key")
                    }
                    .buttonStyle(DSPressButtonStyle(.row))
                    .accessibilityLabel("Add your \(group.provider.displayName) key")
                } else {
                    ForEach(group.models) { model in
                        Button {
                            choice = catalogue.offered(
                                ModelChoice(
                                    provider: group.provider, id: model.id, effort: choice?.effort ?? .default))
                        } label: {
                            DSSettingsRow(
                                title: model.displayName, showsChevron: false,
                                isSelected: choice?.provider == group.provider && choice?.id == model.id,
                                showsSeparator: model.id != group.models.last?.id)
                        }
                        .buttonStyle(DSPressButtonStyle(.row))
                    }
                }
            }
        }
    }

    private func thinking(_ choice: ModelChoice) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSSectionHeader("Thinking", alignment: .flush)
            efforts(choice)
        }
    }

    /// The system's segmented control; five segments can't hold their names at accessibility sizes, so rows do.
    @ViewBuilder private func efforts(_ current: ModelChoice) -> some View {
        let offered = catalogue.efforts(for: current)
        let effort = Binding { current.effort } set: { choice?.effort = $0 }
        if dynamicTypeSize.isAccessibilitySize {
            DSGroupedCard {
                ForEach(offered) { option in
                    Button {
                        effort.wrappedValue = option
                    } label: {
                        DSSettingsRow(
                            title: option.pickerName, showsChevron: false, isSelected: current.effort == option,
                            showsSeparator: option != offered.last)
                    }
                    .buttonStyle(DSPressButtonStyle(.row))
                }
            }
        } else {
            Picker("Thinking", selection: effort) {
                ForEach(offered) { option in
                    Text(option.pickerName).tag(ThinkingEffort?.some(option))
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
    let catalogue: ModelCatalogue
    let keys: ModelKeyStore

    @DefaultModelChoice private var stored

    var body: some View {
        ModelPickerSheet(
            choice: Binding { catalogue.offered(stored) } set: { if let choice = $0 { stored = choice } },
            catalogue: catalogue, keys: keys)
    }
}

private extension ThinkingEffort {
    /// The short name, so five fit across the control.
    var pickerName: String {
        self == .xhigh ? "X High" : displayName
    }
}
