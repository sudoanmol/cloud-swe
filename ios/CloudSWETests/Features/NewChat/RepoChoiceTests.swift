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

    @Test func comparesRepositoriesIgnoringCase() throws {
        let typed = try #require(RepoChoice(pasted: "SudoAnmol/CSE434_Socket_Project"))
        #expect(typed.id == RepoChoice(pasted: "sudoanmol/cse434_socket_project")?.id)
    }

    @Test(arguments: ["main", "release/2.0", "t3/ios-new-chat", "v1.2_x", "_wip"])
    func allowsABranchName(_ name: String) {
        #expect(BranchRules.isValid(name))
    }

    @Test(arguments: ["", "-x", "/x", ".x", "a b", "a..b", "x/", "x.lock", "x~1", String(repeating: "a", count: 201)])
    func refusesABranchName(_ name: String) {
        #expect(!BranchRules.isValid(name))
    }
}

@Suite
struct RecentRepoTests {
    @Test func listsEachRepositoryOfTheLoadedChatsOnceNewestFirst() {
        let chats = [
            chat("sudoanmol/bubbles", at: Sample.ago(hours: 2)),
            chat("sudoanmol/cloud-swe", at: Sample.ago(days: 3)),
            chat(nil, at: Sample.now),
            chat("sudoanmol/cloud-swe", at: Sample.ago(minutes: 1)),
        ]
        let recent = RecentRepo.list(from: chats)
        #expect(recent.map(\.repo.title) == ["cloud-swe", "bubbles"])
        #expect(recent.first?.usedAt == Sample.ago(minutes: 1))
    }

    @Test(arguments: [
        (30.0, "used just now"), (90, "used 1m ago"), (7_200, "used 2h ago"), (3 * 86_400, "used 3d ago"),
        (9 * 86_400, "used last week"), (35 * 86_400, "used in October"), (400 * 86_400, "used in October 2025"),
    ] as [(Double, String)])
    func wordsWhenItWasUsed(secondsAgo: Double, words: String) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let repo = RepoChoice(url: "https://github.com/a/b", name: "a/b")
        let recent = RecentRepo(repo: repo, usedAt: Sample.now.addingTimeInterval(-secondsAgo))
        #expect(recent.age(now: Sample.now, calendar: calendar, locale: Locale(identifier: "en_US")) == words)
    }

    private func chat(_ repo: String?, at date: Date) -> SessionSummary {
        Sample.summary(repo: repo, updatedAt: date)
    }
}
