import Foundation
import Testing

@testable import CloudSWE

/// The picker's field filters the reachable repositories as it is typed.
struct RepoQueryTests {
    private let repos = Sample.repositories

    private func names(_ text: String) -> [String] {
        AccessibleRepository.matching(RepoQuery(text), in: repos).map(\.name)
    }

    @Test func filtersAccessibleAndRecentRepositoriesByWordsAndPastedURL() {
        #expect(names("   ") == repos.map(\.name))
        #expect(RepoQuery("  ").isEmpty)
        #expect(names("CLOUD") == ["sudoanmol/cloud-swe"])
        #expect(names("score api") == ["sudoanmol/scoreboard-api"])
        #expect(names("score nothing").isEmpty)
        #expect(names("https://github.com/SudoAnmol/Bubbles.git") == ["sudoanmol/bubbles"])
        #expect(names("github.com/sudoanmol/retry-lab/") == ["sudoanmol/retry-lab"])

        let recent = RepoChoice(url: "https://github.com/sudoanmol/dotfiles", name: "sudoanmol/dotfiles")
        #expect(RepoQuery("DOT").matches(recent))
        #expect(RepoQuery("https://github.com/sudoanmol/dotfiles").matches(recent))
        #expect(!RepoQuery("bubbles").matches(recent))
    }

    @Test func aPastedRepositoryNothingListedIsStillPasted() {
        let query = RepoQuery("octocat/hello-world")
        #expect(query.pasted?.name == "octocat/hello-world")
        #expect(AccessibleRepository.matching(query, in: repos).isEmpty)
    }
}
