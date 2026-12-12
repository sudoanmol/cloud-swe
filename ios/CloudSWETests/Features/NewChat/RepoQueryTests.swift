import Foundation
import Testing

@testable import CloudSWE

/// The picker's field filters the reachable repositories as it is typed.
struct RepoQueryTests {
    private let repos = Sample.repositories

    private func names(_ text: String) -> [String] {
        AccessibleRepository.matching(RepoQuery(text), in: repos).map(\.name)
    }

    @Test func anEmptyFieldKeepsEveryRepositoryInOrder() {
        #expect(names("").count == repos.count)
        #expect(names("   ") == repos.map(\.name))
        #expect(RepoQuery("  ").isEmpty)
    }

    @Test func matchesAPartOfTheNameInAnyCase() {
        #expect(names("CLOUD") == ["sudoanmol/cloud-swe"])
        #expect(names("socket") == ["sudoanmol/CSE434_Socket_Project"])
        #expect(names("dotf") == ["sudoanmol/dotfiles"])
    }

    @Test func matchesTheOwnerToo() {
        #expect(names("sudoanmol/no") == ["sudoanmol/notes"])
        #expect(names("sudoanmol").count == repos.count)
    }

    @Test func everyWordMustMatch() {
        #expect(names("score api") == ["sudoanmol/scoreboard-api"])
        #expect(names("score nothing").isEmpty)
    }

    @Test func nothingMatchesAWordNoNameHolds() {
        #expect(names("zzz").isEmpty)
    }

    @Test func aPastedURLMatchesTheRepositoryItNames() {
        #expect(names("https://github.com/sudoanmol/bubbles") == ["sudoanmol/bubbles"])
        #expect(names("https://github.com/SudoAnmol/Bubbles.git") == ["sudoanmol/bubbles"])
        #expect(names("github.com/sudoanmol/retry-lab/") == ["sudoanmol/retry-lab"])
    }

    @Test func aPastedRepositoryNothingListedIsStillPasted() {
        let query = RepoQuery("octocat/hello-world")
        #expect(query.pasted?.name == "octocat/hello-world")
        #expect(AccessibleRepository.matching(query, in: repos).isEmpty)
    }

    @Test func filtersARecentRepositoryTheSameWay() throws {
        let recent = RepoChoice(url: "https://github.com/sudoanmol/dotfiles", name: "sudoanmol/dotfiles")
        #expect(RepoQuery("DOT").matches(recent))
        #expect(RepoQuery("https://github.com/sudoanmol/dotfiles").matches(recent))
        #expect(!RepoQuery("bubbles").matches(recent))
    }
}
