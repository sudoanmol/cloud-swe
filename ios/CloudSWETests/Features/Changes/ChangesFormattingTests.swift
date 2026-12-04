import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ChangesFormattingTests {
    @Test func fileCountFormatsSingularAndPluralWithGrouping() {
        #expect(ChangesFormatting.fileCount(0) == "0 files")
        #expect(ChangesFormatting.fileCount(1) == "1 file")
        #expect(ChangesFormatting.fileCount(3) == "3 files")
        #expect(ChangesFormatting.fileCount(1_000) == "1,000 files")
    }

    @Test func truncatedFooterFormatsCount() {
        #expect(ChangesFormatting.truncatedFooter(shownFiles: 1) == "Showing the first 1 changed file.")
        #expect(ChangesFormatting.truncatedFooter(shownFiles: 1_000) == "Showing the first 1,000 changed files.")
    }

    @Test func comparisonLabelNeverInventsMissingBranchData() {
        #expect(ChangesFormatting.comparisonLabel(scope: .branch(), changes: nil, refs: nil) == nil)
        #expect(ChangesFormatting.comparisonLabel(scope: .uncommitted, changes: Sample.changes(), refs: Sample.gitRefs()) == nil)
        #expect(
            ChangesFormatting.comparisonLabel(scope: .commit(sha: "3a71d05c9e42"), changes: nil, refs: nil)
                == .single("3a71d05")
        )
        #expect(
            ChangesFormatting.comparisonLabel(scope: .branch(), changes: Sample.changes(), refs: Sample.gitRefs())
                == .range(from: "retry-429", to: "origin/main")
        )
        #expect(
            ChangesFormatting.comparisonLabel(
                scope: .branch(base: "origin/staging"), changes: Sample.changes(), refs: Sample.gitRefs()
            ) == .range(from: "retry-429", to: "origin/staging")
        )
    }

    @Test func isFoldableMatchesCodeDiffViewRules() {
        let withHunks = Sample.fileChange("a.ts", patch: Sample.proxyPatch)
        let nullPatch = Sample.fileChange("b.ts", patch: nil)
        let binary = FileChange(
            path: "logo.png", oldPath: nil, status: Open(.added),
            added: nil, removed: nil, binary: true, patch: "Binary files differ", patchTruncated: false
        )
        let pureRename = FileChange(
            path: "new.ts", oldPath: "old.ts", status: Open(.renamed),
            added: 0, removed: 0, binary: false,
            patch: "diff --git a/old.ts b/new.ts\nrename from old.ts\nrename to new.ts\n",
            patchTruncated: false
        )

        #expect(ChangesFormatting.isFoldable(withHunks))
        #expect(!ChangesFormatting.isFoldable(nullPatch))
        #expect(!ChangesFormatting.isFoldable(binary))
        #expect(!ChangesFormatting.isFoldable(pureRename))
    }

    @Test func equivalentScopeResolvesDefaultBase() {
        #expect(ChangesFormatting.isEquivalentScope(.branch(base: nil), .branch(base: "origin/main"), defaultBase: "origin/main"))
        #expect(!ChangesFormatting.isEquivalentScope(.branch(base: nil), .branch(base: "origin/staging"), defaultBase: "origin/main"))
        #expect(ChangesFormatting.isEquivalentScope(.uncommitted, .uncommitted, defaultBase: "origin/main"))
        #expect(ChangesFormatting.isEquivalentScope(.commit(sha: "abc"), .commit(sha: "abc"), defaultBase: nil))
        #expect(!ChangesFormatting.isEquivalentScope(.commit(sha: "abc"), .commit(sha: "def"), defaultBase: nil))
    }

    @Test func refAndCommitFiltersMatchNamesSourcesAndSubjects() {
        let refs = Sample.gitRefs().refs
        #expect(ChangesFormatting.filterRefs(refs, query: "").count == 3)
        #expect(ChangesFormatting.filterRefs(refs, query: "staging").map(\.name) == ["origin/staging"])
        #expect(ChangesFormatting.filterRefs(refs, query: "sandbox").map(\.name) == ["main"])

        let commits = Sample.gitRefs().commits
        #expect(ChangesFormatting.filterCommits(commits, query: "").count == 2)
        #expect(ChangesFormatting.filterCommits(commits, query: "jittered").map(\.sha) == ["3a71d05c9e42"])
        #expect(ChangesFormatting.filterCommits(commits, query: "9f2c1e7").map(\.sha) == ["9f2c1e7a4b8d"])
    }
}
