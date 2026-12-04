import Foundation
import Observation

/// Drives `ChangesScreen` and `CompareSheet`: loads diffs and Git refs on open, on scope or repository change,
/// and on pull to refresh. Never polls (each read wakes a sleeping sandbox and extends its idle timer).
@Observable
final class ChangesModel {
    let sessionID: SessionID
    let repos: [Repo]

    private(set) var selectedRepo: String?
    private(set) var scope: ChangesQuery.Scope
    private(set) var state: Loadable<Changes> = .loading
    private(set) var refs: GitRefs?
    private(set) var isLoadingRefs = false
    private(set) var refsError: ServiceError?
    var collapsedPaths: Set<String>

    private let service: any CloudService
    private var workspaceState: Workspace.State?
    private var hasLoadedInitial = false
    private var appliedInitialCollapsed = false
    private let initialCollapsed: Set<String>

    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var refsGeneration = 0
    @ObservationIgnored nonisolated(unsafe) private var activeTask: Task<Void, Never>?

    init(
        sessionID: SessionID,
        service: any CloudService,
        workspaceState: Workspace.State? = nil,
        repos: [Repo] = [],
        initialScope: ChangesQuery.Scope = .branch(),
        initialRepo: String? = nil,
        initialCollapsed: Set<String> = []
    ) {
        self.sessionID = sessionID
        self.service = service
        self.workspaceState = workspaceState
        self.repos = repos
        self.scope = initialScope
        self.selectedRepo = initialRepo
        self.initialCollapsed = initialCollapsed
        self.collapsedPaths = initialCollapsed
    }

    deinit {
        activeTask?.cancel()
    }

    // MARK: Derived state

    /// True while a first or retried read is waking a sandbox that wasn't already running.
    var isWaking: Bool {
        guard case .loading = state else { return false }
        guard let workspaceState else { return false }
        return workspaceState != .running && workspaceState != .deleted
    }

    var diffFiles: [CodeDiffFile] {
        (state.value?.files ?? []).map(ChangesFormatting.diffFile(from:))
    }

    var foldablePaths: Set<String> {
        guard let files = state.value?.files else { return [] }
        return Set(files.filter(ChangesFormatting.isFoldable).map(\.path))
    }

    var canToggleCollapseAll: Bool {
        !foldablePaths.isEmpty
    }

    var areAllCollapsed: Bool {
        let foldable = foldablePaths
        return !foldable.isEmpty && foldable.isSubset(of: collapsedPaths)
    }

    var footer: String? {
        guard let changes = state.value, changes.truncated else { return nil }
        return ChangesFormatting.truncatedFooter(shownFiles: changes.totals.files)
    }

    var comparisonLabel: ComparisonChipLabel? {
        ChangesFormatting.comparisonLabel(scope: scope, changes: state.value, refs: refs)
    }

    var resolvedBaseRef: String? {
        switch scope {
        case .branch(let base):
            base ?? state.value?.base?.ref ?? refs?.defaultBase
        case .uncommitted, .commit:
            refs?.defaultBase
        }
    }

    var showsRepoChip: Bool {
        repos.count > 1
    }

    var activeRepo: Repo? {
        if let selectedRepo, let match = repos.first(where: { $0.path == selectedRepo }) {
            return match
        }
        return repos.first(where: \.base) ?? repos.first
    }

    var canOpenCompare: Bool {
        if isWaking { return false }
        if case .failed(let error) = state, error.code == .sandboxDeleted || error.code == .sandboxLimitReached {
            return false
        }
        return true
    }

    // MARK: Loading

    /// Called once when the screen opens (`.task`). Does nothing if already started.
    func loadIfNeeded() async {
        guard !hasLoadedInitial else { return }
        hasLoadedInitial = true
        await performFetch(includeRefs: true, keepCurrentContent: false)
    }

    /// Pull-to-refresh or "Try again": reloads both changes and refs for the active scope and repo.
    func refresh() async {
        activeTask?.cancel()
        hasLoadedInitial = true
        await performFetch(includeRefs: true, keepCurrentContent: state.value != nil)
    }

    /// Applies a new scope chosen in `CompareSheet`. No-ops if it resolves to the current scope.
    func selectScope(_ newScope: ChangesQuery.Scope) {
        let defaultBase = refs?.defaultBase ?? state.value?.base?.ref
        guard !ChangesFormatting.isEquivalentScope(scope, newScope, defaultBase: defaultBase) else { return }
        scope = newScope
        collapsedPaths = []
        appliedInitialCollapsed = true
        scheduleFetch(includeRefs: refs == nil, keepCurrentContent: false)
    }

    /// Switches to another repository in a multi-repo session.
    func selectRepo(_ path: String?) {
        let normalized = path == repos.first(where: \.base)?.path ? nil : path
        guard normalized != selectedRepo else { return }
        selectedRepo = normalized
        scope = .branch()
        refs = nil
        refsError = nil
        collapsedPaths = []
        appliedInitialCollapsed = true
        scheduleFetch(includeRefs: true, keepCurrentContent: false)
    }

    /// Loads `gitRefs` when `CompareSheet` opens and refs haven't loaded yet.
    func loadRefsIfNeeded() async {
        guard refs == nil, !isLoadingRefs else { return }
        await fetchRefs()
    }

    func reloadRefs() async {
        await fetchRefs()
    }

    func toggleCollapseAll() {
        let foldable = foldablePaths
        guard !foldable.isEmpty else { return }
        if foldable.isSubset(of: collapsedPaths) {
            collapsedPaths.removeAll()
        } else {
            collapsedPaths = foldable
        }
    }

    // MARK: Private

    private func scheduleFetch(includeRefs: Bool, keepCurrentContent: Bool) {
        activeTask?.cancel()
        generation += 1
        let ticket = generation
        let query = ChangesQuery(repo: selectedRepo, scope: scope, patches: true)
        let refsQuery = RefsQuery(repo: selectedRepo)
        let service = self.service
        let sessionID = self.sessionID
        if !keepCurrentContent {
            state = .loading
        }
        activeTask = Task { [weak self] in
            do {
                let loaded = try await service.changes(in: sessionID, query)
                guard !Task.isCancelled, let self, ticket == self.generation else { return }
                self.applyLoadedChanges(loaded)
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, let self, ticket == self.generation else { return }
                self.applyChangesFailure(ServiceError(thrown: error))
                return
            }

            if includeRefs {
                guard let self else { return }
                await self.fetchRefs(query: refsQuery)
            }
        }
    }

    private func performFetch(includeRefs: Bool, keepCurrentContent: Bool) async {
        generation += 1
        let ticket = generation
        let query = ChangesQuery(repo: selectedRepo, scope: scope, patches: true)
        let refsQuery = RefsQuery(repo: selectedRepo)
        if !keepCurrentContent {
            state = .loading
        }

        do {
            let loaded = try await service.changes(in: sessionID, query)
            guard !Task.isCancelled, ticket == generation else { return }
            applyLoadedChanges(loaded)
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, ticket == generation else { return }
            applyChangesFailure(ServiceError(thrown: error))
            return
        }

        if includeRefs {
            await fetchRefs(query: refsQuery)
        }
    }

    private func applyLoadedChanges(_ loaded: Changes) {
        workspaceState = .running
        state = .loaded(loaded)
        if !appliedInitialCollapsed {
            appliedInitialCollapsed = true
            collapsedPaths = initialCollapsed.intersection(foldablePaths)
        } else {
            collapsedPaths = collapsedPaths.intersection(foldablePaths)
        }
    }

    private func applyChangesFailure(_ serviceError: ServiceError) {
        if serviceError.code == .sandboxDeleted {
            workspaceState = .deleted
        }
        state = .failed(serviceError)
    }

    private func fetchRefs(query: RefsQuery? = nil) async {
        refsGeneration += 1
        let ticket = refsGeneration
        isLoadingRefs = true
        refsError = nil
        let resolvedQuery = query ?? RefsQuery(repo: selectedRepo)
        defer {
            if ticket == refsGeneration { isLoadingRefs = false }
        }
        do {
            let loaded = try await service.gitRefs(in: sessionID, resolvedQuery)
            guard !Task.isCancelled, ticket == refsGeneration else { return }
            refs = loaded
            refsError = nil
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, ticket == refsGeneration else { return }
            refsError = ServiceError(thrown: error)
        }
    }
}
