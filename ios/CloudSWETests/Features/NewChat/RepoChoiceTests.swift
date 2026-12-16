import Foundation
import Testing

@testable import CloudSWE

@Suite
struct RepoChoiceTests {
    @Test(arguments: [
        "sudoanmol/cloud-swe", "  sudoanmol/cloud-swe\n", "github.com/sudoanmol/cloud-swe",
        "https://github.com/sudoanmol/cloud-swe", "HTTPS://WWW.GitHub.com/sudoanmol/cloud-swe",
        "https://github.com/sudoanmol/cloud-swe.git", "https://github.com/sudoanmol/cloud-swe/",
    ])
    func readsAPastedRepository(_ text: String) throws {
        let repo = try #require(RepoChoice(pasted: text))
        #expect(repo.url == "https://github.com/sudoanmol/cloud-swe")
        #expect(repo.owner == "sudoanmol")
        #expect(repo.title == "cloud-swe")
    }

    @Test(arguments: [
        "", "cloud-swe", "sudoanmol/", "/cloud-swe", "sudoanmol/cloud-swe/tree/main", "-owner/repo", "owner/..",
        "owner/a repo", "https://gitlab.com/owner/repo", "https://sudoanmol/cloud-swe", "git@github.com:owner/repo.git",
        "https://github.com/owner/repo?tab=readme",
    ])
    func refusesAnythingElse(_ text: String) {
        #expect(RepoChoice(pasted: text) == nil)
    }

    @Test func branchRulesValidateNames() {
        for valid in ["main", "release/2.0", "t3/ios-new-chat", "v1.2_x", "_wip"] {
            #expect(BranchRules.isValid(valid), "expected valid: \(valid)")
        }
        for invalid in ["", "-x", "/x", ".x", "a b", "a..b", "x/", "x.lock", "x~1", String(repeating: "a", count: 201)] {
            #expect(!BranchRules.isValid(invalid), "expected invalid: \(invalid)")
        }
    }
}
