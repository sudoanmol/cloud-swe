import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct WorkspacePathsTests {
    private let paths = WorkspacePaths(repos: [
        Sample.repo(url: "https://github.com/sudoanmol/cloud-swe-e2e"),
        Sample.repo(url: "https://github.com/sudoanmol/bubbles", base: false),
    ])

    @Test func anAbsolutePathUnderTheHomeFolderLosesTheRoot() {
        #expect(paths.resolve("/home/user/cloud-swe-e2e/src/x.ts") == "cloud-swe-e2e/src/x.ts")
        #expect(paths.resolve("/home/user/notes.md") == "notes.md")
    }

    @Test func anAbsolutePathUnderTheDockerRootLosesIt() {
        let id = "0b9c1c64-8f61-4a43-b3e1-5a2f1c5e9a10"
        #expect(paths.resolve("/workspace/\(id)/cloud-swe-e2e/src/x.ts") == "cloud-swe-e2e/src/x.ts")
        #expect(paths.resolve("/workspace/cloud-swe-e2e/src/x.ts") == "cloud-swe-e2e/src/x.ts")
    }

    @Test func anAbsolutePathUnderAnUnknownRootIsFoundByItsRepository() {
        #expect(paths.resolve("/srv/sandbox/bubbles/Scoreboard.tsx") == "bubbles/Scoreboard.tsx")
    }

    @Test func anAbsolutePathOutsideTheWorkspaceHasNoFile() {
        #expect(paths.resolve("/etc/hosts") == nil)
        #expect(paths.resolve("/tmp/out.log") == nil)
        #expect(paths.resolve("/home/user") == nil)
        #expect(paths.resolve("/home/user/../etc/passwd") == nil)
    }

    @Test func aPathThatStartsWithARepositoryFolderIsRelativeToTheWorkspace() {
        #expect(paths.resolve("cloud-swe-e2e/src/x.ts") == "cloud-swe-e2e/src/x.ts")
        #expect(paths.resolve("bubbles/styles.css") == "bubbles/styles.css")
        #expect(paths.resolve("./cloud-swe-e2e/src//x.ts") == "cloud-swe-e2e/src/x.ts")
    }

    @Test func anyOtherRelativePathIsRelativeToTheBaseRepository() {
        #expect(paths.resolve("src/x.ts") == "cloud-swe-e2e/src/x.ts")
        #expect(paths.resolve("README.md") == "cloud-swe-e2e/README.md")
        #expect(paths.resolve("cloud-swe-e2e-old/x.ts") == "cloud-swe-e2e/cloud-swe-e2e-old/x.ts")
        #expect(WorkspacePaths(repos: []).resolve("src/x.ts") == "src/x.ts")
        #expect(WorkspacePaths(session: nil).resolve("./a/b.txt") == "a/b.txt")
    }

    @Test func aFolderOfTwoPartsCountsAsAWholeFolder() {
        let nested = WorkspacePaths(repos: [Sample.repo(url: "https://github.com/o/r", base: true)].map {
            Repo(url: $0.url, path: "work/r", base: true)
        })
        #expect(nested.resolve("work/r/a.ts") == "work/r/a.ts")
        #expect(nested.resolve("work/other.ts") == "work/r/work/other.ts")
        #expect(nested.resolve("/home/user/work/r/a.ts") == "work/r/a.ts")
    }

    @Test func aLeadingAtSignAndTildeAreTheToolsOwnSpellings() {
        #expect(paths.resolve("@src/x.ts") == "cloud-swe-e2e/src/x.ts")
        #expect(paths.resolve("~/cloud-swe-e2e/src/x.ts") == "cloud-swe-e2e/src/x.ts")
        #expect(paths.resolve("~") == nil)
    }

    @Test func climbingOutControlCharsOrNamingNothingHasNoFile() {
        #expect(paths.resolve("../secret") == nil)
        #expect(paths.resolve("src/../../x") == nil)
        #expect(paths.resolve("") == nil)
        #expect(paths.resolve("  ") == nil)
        #expect(paths.resolve(".") == nil)
        #expect(paths.resolve("~/") == nil)
        #expect(paths.resolve("src/x\0.ts") == nil)
        #expect(paths.resolve("cloud-swe-e2e/READ\nME.md") == nil)
        #expect(paths.resolve("/home/user/a\0b") == nil)
    }

    @Test func theBaseIsTheFirstRepositoryWhenNoneIsMarked() {
        let none = WorkspacePaths(repos: [Repo(url: "https://github.com/o/a", path: "a", base: false)])
        #expect(none.resolve("x.ts") == "a/x.ts")
    }
}
