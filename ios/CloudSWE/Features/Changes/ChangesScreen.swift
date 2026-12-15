import SwiftUI

/// Changes and its states: what changed in one of the session's repositories. It is pushed in a `NavigationStack`,
/// whose bar has the way back.
struct ChangesScreen: View {
    /// The chat's session as it is now, for its sandbox's state and its repositories.
    let session: Session
    @State private var model: ChangesModel
    @State private var isComparing = false

    init(session: Session, service: any CloudService) {
        self.init(session: session, model: ChangesModel(session: session, service: service))
    }

    init(session: Session, model: ChangesModel) {
        self.session = session
        _model = State(initialValue: model)
    }

    var body: some View {
        VStack(spacing: 0) {
            ChangesChips(session: session, model: model) { isComparing = true }
            if let failure = model.refreshFailure {
                DSBannerCard(failure.readMessage, style: .error(systemImage: "exclamationmark.triangle"))
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.top, DSSpacing.sm)
            }
            content
        }
        .background(DSColor.background)
        .navigationTitle("Changes")
        .toolbarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text("Changes")
                    .font(DSType.bodyStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .accessibilityAddTraits(.isHeader)
            }
        }
        .onAppear { CodeViewerPool.shared.prepare() }
        .task(id: model.query) { await model.loadMissing() }
        .sheet(isPresented: $isComparing) {
            CompareSheet(model: model, repo: ChangesFormatting.repo(model.query.repo, in: session.repos))
        }
    }

    @ViewBuilder private var content: some View {
        switch model.changes {
        case .loading:
            SandboxReadPage {
                SandboxStateView(
                    kind: .loading(waking: SandboxFailure.wakes(session.workspace.state.known)), failureTitle: "",
                    fillsSpace: false, retry: {})
            }
        case .failed(let error):
            SandboxReadPage {
                SandboxStateView(
                    kind: .failed(SandboxFailure(error)), failureTitle: "Couldn’t load changes",
                    missingTitle: ChangesFormatting.missingTitle(error), fillsSpace: false
                ) {
                    Task { await model.retry() }
                }
            }
            .refreshable { await model.refresh() }
        case .loaded(let changes) where changes.files.isEmpty && !changes.truncated:
            SandboxReadPage {
                DSEmptyStateView(
                    systemImage: "checkmark.seal.text.page", title: ChangesFormatting.emptyTitle(model.query.scope))
            }
            .refreshable { await model.refresh() }
        case .loaded(let changes):
            ChangesDiff(model: model, changes: changes)
        }
    }
}
