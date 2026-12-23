import Observation

/// What `ChangesScreen` and `CompareSheet` read from the sandbox: one repository's changes for one comparison, and the
/// branches and commits to pick another from. A read wakes a sleeping sandbox and costs money, so it happens on open,
/// for another choice, and when the person pulls to refresh or tries again. Nothing polls.
@Observable
final class ChangesModel {
    /// The repository and comparison on screen.
    private(set) var query: ChangesQuery
    /// Another choice gets a read of its own, so a late answer for the one before is dropped.
    private(set) var changes: SandboxRead<ShownChanges>
    private(set) var refs: SandboxRead<GitRefs>
    /// The paths of the folded files.
    var collapsed: Set<String> = []

    private let readChanges: (ChangesQuery) -> SandboxRead<ShownChanges>
    private let readRefs: (String?) -> SandboxRead<GitRefs>

    init(session: Session, service: any CloudService) {
        let id = session.id
        readChanges = { query in
            SandboxRead {
                let answer = try await service.changes(in: id, query)
                CodeViewerLog.mark("changes read")
                return await ShownChanges(answer)
            }
        }
        readRefs = { repo in
            SandboxRead { try await service.gitRefs(in: id, repo: repo) }
        }
        // Without a repository the server reads the base one, which a session that only cloned others doesn't have.
        let query = ChangesQuery(repo: session.repos.contains(where: \.base) ? nil : session.repos.first?.path)
        self.query = query
        changes = readChanges(query)
        refs = readRefs(query.repo)
    }

    // MARK: Reading

    /// Reads what the choice on screen doesn't have yet. The screen runs it on open and after another choice, so
    /// coming back to a screen that has its answers reads nothing.
    func loadMissing() async {
        async let diff: Void = loadIfUnread(changes)
        async let picker: Void = loadIfUnread(refs)
        _ = await (diff, picker)
    }

    private func loadIfUnread(_ read: SandboxRead<some Any>) async {
        if read.value == nil, read.failure == nil { await read.load() }
    }

    /// Pull to refresh and "Try again": reads both and keeps what is on screen until the answers replace it.
    func refresh() async {
        async let diff: Void = changes.load()
        async let picker: Void = refs.load()
        _ = await (diff, picker)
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
        refs = readRefs(repo)
        startOver()
    }

    private func startOver() {
        changes = readChanges(query)
        collapsed = []
    }

    // MARK: Folding

    private var foldable: Set<String> { changes.value?.foldable ?? [] }

    var canFold: Bool { !foldable.isEmpty }

    var isAllFolded: Bool { canFold && foldable.isSubset(of: collapsed) }

    /// "Collapse all", or "Expand all" once every file is folded.
    func toggleAll() {
        collapsed = isAllFolded ? [] : foldable
    }
}

/// One answer as the screen shows it, with the code viewer's payload, which can be megabytes, and the files that have
/// lines to fold. Both are worked out off the main actor when the answer arrives, never while a screen draws.
nonisolated struct ShownChanges: Sendable {
    let changes: Changes
    /// Nil when the answer did not encode, which leaves the viewer empty.
    let payload: String?
    let foldable: Set<String>

    @concurrent init(_ changes: Changes) async {
        self.changes = changes
        payload = try? await CodeViewerPayload.diff(
            changes.files.map(CodeDiffFile.init), footer: ChangesFormatting.truncationNote(changes))
        foldable = Set(changes.files.filter(ChangesFormatting.hasHunks).map(\.path))
    }
}
