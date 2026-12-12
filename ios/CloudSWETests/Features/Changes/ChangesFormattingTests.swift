import Testing

@testable import CloudSWE

struct ChangesFormattingTests {
    private let changes = ChangesSamples.board
    private let refs = Sample.gitRefs()

    private func shown(_ scope: ChangesQuery.Scope, changes: Changes?, refs: GitRefs?) -> String? {
        ChangesFormatting.sides(scope, changes: changes, refs: refs)?.shown
    }

    @Test func theSidesWaitForTheServerToNameBoth() {
        #expect(shown(.branch(), changes: nil, refs: nil) == nil)
        #expect(shown(.branch(), changes: changes, refs: nil) == nil)
        #expect(shown(.branch(), changes: nil, refs: refs) == "retry-429 → origin/main")
        #expect(shown(.branch(base: "origin/staging"), changes: changes, refs: refs) == "retry-429 → origin/staging")
        #expect(
            ChangesFormatting.sides(.branch(), changes: changes, refs: refs)?.spoken
                == "retry-429 compared with origin/main")
    }

    @Test func aDetachedHeadIsNamedByItsCommit() {
        #expect(shown(.branch(), changes: changes, refs: Sample.gitRefs(branch: nil)) == "3a71d05 → origin/main")
    }

    @Test func uncommittedWorkHasNoSidesAndACommitHasOne() {
        #expect(shown(.uncommitted, changes: changes, refs: refs) == nil)
        #expect(shown(.commit(sha: "3a71d05c9e42"), changes: nil, refs: nil) == "3a71d05")
    }

    @Test func theTruncationNoteSaysWhatWasCut() {
        #expect(ChangesFormatting.truncationNote(changes) == nil)
        #expect(ChangesFormatting.truncationNote(ChangesSamples.cutShort) == "Showing the first 1,000 changed files.")
        #expect(
            ChangesFormatting.truncationNote(ChangesSamples.long(files: 2)) == "Showing the first part of the changes.")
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

    @Test func aBranchSaysWhereItLives() {
        let local = GitRefs.Ref(name: "main", remote: false, sha: "9f2c1e7")
        let remote = GitRefs.Ref(name: "origin/main", remote: true, sha: "9f2c1e7")

        #expect(ChangesFormatting.source(of: local, in: Sample.repo()) == "in the sandbox")
        #expect(ChangesFormatting.source(of: remote, in: Sample.repo()) == "on GitHub")
        #expect(
            ChangesFormatting.source(of: remote, in: Sample.repo(url: "https://git.example.com/a/b"))
                == "on the remote")
    }

    @Test func aQueryWithoutARepositoryNamesTheBaseOne() {
        let repos = [ChangesSamples.secondRepo, Sample.repo()]

        #expect(ChangesFormatting.repo(nil, in: repos)?.path == "cloud-swe")
        #expect(ChangesFormatting.repo("bubbles", in: repos)?.path == "bubbles")
    }

    @Test func theViewerGetsEverythingAboutAFile() {
        let file = Sample.fileChange(
            "docs/a.md", status: .added, added: 4, removed: 0, patch: "patch", patchTruncated: true)

        #expect(
            CodeDiffFile(file)
                == CodeDiffFile(
                    path: "docs/a.md", oldPath: nil, status: "added", added: 4, removed: 0, binary: false,
                    patch: "patch", patchTruncated: true))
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

    @Test func aRefusalKeepsTheServersWords() {
        #expect(
            ServiceError.refusal(.sandboxDeleted).readMessage
                == "This session's sandbox was deleted after a long time asleep. Send a message to start a new one.")
        #expect(
            ServiceError.noAnswer.readMessage == "No connection. Check your network and try again.")
    }

    @Test func aMissingRepositoryOrBranchHasItsOwnHeadline() {
        #expect(ChangesFormatting.missingTitle(.refusal(.repoNotFound)) == "No repository yet")
        #expect(ChangesFormatting.missingTitle(.refusal(.refNotFound)) == "That branch isn’t there")
    }
}
