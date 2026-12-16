import Testing

@testable import CloudSWE

struct ChangesFormattingTests {
    private let changes = ChangesSamples.board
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

        #expect(ChangesFormatting.hasHunks(Sample.fileChange(patch: CodeViewerSamples.proxyPatch)))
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
}

struct SandboxReadStatesTests {
    @Test func onlyASleepingSandboxIsWoken() {
        #expect(!SandboxFailure.wakes(.running))
        #expect(!SandboxFailure.wakes(.deleted))
        #expect(!SandboxFailure.wakes(nil))
        #expect(SandboxFailure.wakes(.stopped))
        #expect(SandboxFailure.wakes(.starting))
        #expect(SandboxFailure.wakes(.unreachable))
    }
}
