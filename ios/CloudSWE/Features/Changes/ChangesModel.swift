import Observation

/// What `ChangesScreen` and `CompareSheet` read from the sandbox: one repository's changes for one comparison, and the
/// branches and commits to pick another from. A read wakes a sleeping sandbox and costs money, so it happens on open,
/// for another choice, and when the person pulls to refresh or tries again. Nothing polls.
@Observable
final class ChangesModel {
    struct LoadedChanges {
        let changes: Changes
        let viewer: ChangesViewer
        /// Why a refresh failed while an answer stayed on screen.
        var refreshFailure: ServiceError?
    }

    /// The repository and comparison on screen.
    private(set) var query: ChangesQuery
    private(set) var loaded: Loadable<LoadedChanges> = .loading
    private(set) var refs: Loadable<GitRefs> = .loading
    /// The paths of the folded files.
    var collapsed: Set<String> = []

    private let sessionID: SessionID
    private let service: any CloudService

    init(session: Session, service: any CloudService) {
        sessionID = session.id
        self.service = service
        // Without a repository the server reads the base one, which a session that only cloned others doesn't have.
        query = ChangesQuery(repo: session.repos.contains(where: \.base) ? nil : session.repos.first?.path)
    }

    var changes: Loadable<Changes> {
        switch loaded {
        case .loading: .loading
        case .loaded(let value): .loaded(value.changes)
        case .failed(let error): .failed(error)
        }
    }

    var viewer: ChangesViewer? { loaded.value?.viewer }
    var refreshFailure: ServiceError? { loaded.value?.refreshFailure }

    // MARK: Reading

    /// Reads what the choice on screen doesn't have yet. The screen runs it on open and after another choice, so
    /// coming back to a screen that has its answers reads nothing.
    func loadMissing() async {
        async let diff: Void = loadChangesIfMissing()
        async let picker: Void = loadRefsIfMissing()
        _ = await (diff, picker)
    }

    /// Pull to refresh: reads both again and keeps what is on screen until the answers replace it.
    func refresh() async {
        async let diff: Void = readChanges()
        async let picker: Void = readRefs()
        _ = await (diff, picker)
    }

    /// "Try again" under a failed read.
    func retry() async {
        if loaded.value == nil { loaded = .loading }
        if refs.value == nil { refs = .loading }
        await refresh()
    }

    /// "Try again" in the picker.
    func retryRefs() async {
        refs = .loading
        await readRefs()
    }

    private func loadChangesIfMissing() async {
        if case .loading = loaded { await readChanges() }
    }

    private func loadRefsIfMissing() async {
        if case .loading = refs { await readRefs() }
    }

    private func readChanges() async {
        let asked = query
        do {
            let answer = try await service.changes(in: sessionID, asked)
            CodeViewerLog.mark("changes read")
            let viewer = await ChangesViewer(answer)
            guard asked == query else { return }
            loaded = .loaded(LoadedChanges(changes: answer, viewer: viewer, refreshFailure: nil))
        } catch is CancellationError {
        } catch {
            guard asked == query else { return }
            let failure = ServiceError(thrown: error)
            if case .loaded(var current) = loaded {
                current.refreshFailure = failure
                loaded = .loaded(current)
            } else {
                loaded = .failed(failure)
            }
        }
    }

    private func readRefs() async {
        let repo = query.repo
        do {
            let answer = try await service.gitRefs(in: sessionID, RefsQuery(repo: repo))
            guard repo == query.repo else { return }
            refs = .loaded(answer)
        } catch is CancellationError {
        } catch {
            // Held refs stay: a failed refresh is already said for the changes.
            guard repo == query.repo, refs.value == nil else { return }
            refs = .failed(ServiceError(thrown: error))
        }
    }

    // MARK: Choosing

    /// Another comparison of the same repository.
    func compare(_ scope: ChangesQuery.Scope) {
        guard scope != query.scope else { return }
        query.scope = scope
        startOver()
    }

    /// Another of the session's repositories, compared with its own default branch. Nil is the base one.
    func show(repo: String?) {
        guard repo != query.repo else { return }
        query = ChangesQuery(repo: repo)
        refs = .loading
        startOver()
    }

    private func startOver() {
        loaded = .loading
        collapsed = []
    }

    // MARK: Folding

    private var foldable: Set<String> { viewer?.foldable ?? [] }

    var canFold: Bool { !foldable.isEmpty }

    var isAllFolded: Bool { canFold && foldable.isSubset(of: collapsed) }

    /// "Collapse all", or "Expand all" once every file is folded.
    func toggleAll() {
        collapsed = isAllFolded ? [] : foldable
    }
}

/// What the code viewer needs from one answer: its payload, which can be megabytes, and the files that have lines to
/// fold. Both are worked out off the main actor when the answer arrives, never while a screen draws.
nonisolated struct ChangesViewer: Sendable {
    /// Nil when the answer did not encode, which leaves the viewer empty.
    let payload: String?
    let foldable: Set<String>

    @concurrent init(_ changes: Changes) async {
        payload = try? await CodeViewerPayload.diff(
            changes.files.map(CodeDiffFile.init), footer: ChangesFormatting.truncationNote(changes),
            strings: ChangesFormatting.diffStrings)
        foldable = Set(changes.files.filter(ChangesFormatting.hasHunks).map(\.path))
    }
}
