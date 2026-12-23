import Testing

@testable import CloudSWE

struct ChangesFormattingTests {
    private let changes = Sample.changes()
    private let refs = Sample.gitRefs()

    private func shown(_ scope: ChangesQuery.Scope, changes: Changes?, refs: GitRefs?) -> String? {
        ChangesFormatting.sides(scope, changes: changes, refs: refs)?.shown
    }

    @Test func theSidesWaitForBothAndFallBackToDetachedHeadCommit() {
        #expect(shown(.branch(), changes: nil, refs: nil) == nil)
        #expect(shown(.branch(), changes: changes, refs: nil) == nil)
        #expect(shown(.branch(), changes: nil, refs: refs) == "retry-429 → origin/main")
        #expect(shown(.branch(base: "origin/staging"), changes: changes, refs: refs) == "retry-429 → origin/staging")
        #expect(shown(.branch(), changes: changes, refs: Sample.gitRefs(branch: nil)) == "3a71d05 → origin/main")
    }

    @Test func theTruncationNoteDistinguishesFileListFromPatchCuts() {
        #expect(ChangesFormatting.truncationNote(changes) == nil)
        let cutFiles = ChangesFormatting.truncationNote(ChangesSamples.cutShort)
        let cutPatches = ChangesFormatting.truncationNote(ChangesSamples.long(files: 2))
        #expect(cutFiles != nil)
        #expect(cutPatches != nil)
        #expect(cutFiles != cutPatches)
    }

    @Test func onlyFilesWithLinesCanBeFolded() {
        let rename = Sample.fileChange(
            "new.ts", status: .renamed, added: 0, removed: 0,
            patch: "diff --git a/old.ts b/new.ts\nrename from old.ts\nrename to new.ts\n")

        #expect(ChangesFormatting.hasHunks(Sample.fileChange()))
        #expect(!ChangesFormatting.hasHunks(Sample.fileChange(patch: nil)))
        #expect(!ChangesFormatting.hasHunks(Sample.fileChange(added: nil, removed: nil, patch: "Binary files differ")))
        #expect(!ChangesFormatting.hasHunks(rename))
    }

    @Test func theDefaultBranchComesFirstAndASearchNarrows() {
        let refs = Sample.gitRefs(refs: [
            .init(name: "main", remote: false, sha: "9f2c1e7a4b8d"),
            .init(name: "origin/main", remote: true, sha: "9f2c1e7a4b8d"),
            .init(name: "origin/staging", remote: true, sha: "51be0d93a6f1"),
        ])

        #expect(
            ChangesFormatting.branches(refs, matching: "").map(\.name) == ["origin/main", "main", "origin/staging"])
        #expect(ChangesFormatting.branches(refs, matching: " STAG ").map(\.name) == ["origin/staging"])
        #expect(ChangesFormatting.branches(refs, matching: "release").isEmpty)
    }

    @Test func eachComparisonHasItsOwnWords() {
        let commit = ChangesFormatting.sides(.commit(sha: "3a71d05c9e42"), changes: changes, refs: refs)
        #expect(commit == .init(shown: "3a71d05", spoken: "Commit 3a71d05"))
        #expect(ChangesFormatting.sides(.uncommitted, changes: changes, refs: refs) == nil)
        let branch = ChangesFormatting.sides(.branch(), changes: changes, refs: refs)
        #expect(branch?.spoken == "retry-429 compared with origin/main")

        #expect(ChangesFormatting.emptyTitle(.uncommitted) == "No uncommitted changes")
        #expect(ChangesFormatting.emptyTitle(.commit(sha: "3a71d05c9e42")) == "No changes in this commit")
        #expect(ChangesFormatting.missingTitle(.refusal(.refNotFound)) == "That branch isn’t there")
        #expect(ChangesFormatting.missingTitle(.refusal(.repoNotFound)) == "No repository yet")
    }
}

struct SandboxReadStatesTests {
    @Test func onlyASleepingSandboxIsWoken() {
        #expect(!SandboxReadState.wakes(.running))
        #expect(!SandboxReadState.wakes(.deleted))
        #expect(!SandboxReadState.wakes(nil))
        #expect(SandboxReadState.wakes(.stopped))
        #expect(SandboxReadState.wakes(.starting))
        #expect(SandboxReadState.wakes(.unreachable))
    }
}
