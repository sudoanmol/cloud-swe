import Foundation
import Testing

@testable import CloudSWE

/// The two answers the account and repository routes give, in the shapes the contract freezes
/// (`docs/architecture.md`): read from the JSON the server writes, with the tolerance the app promises.
struct AccountTests {
    static let account = """
        { "github": { "id": "583231", "login": "octocat", "name": "The Octocat",
                      "avatarUrl": "https://avatars.githubusercontent.com/u/583231?v=4" } }
        """

    static let repositories = """
        { "repositories": [
            { "url": "https://github.com/octocat/hello-world", "name": "octocat/hello-world",
              "private": false, "defaultBranch": "main", "pushedAt": "2026-12-10T14:03:00Z" },
            { "url": "https://github.com/octocat/secret", "name": "octocat/secret",
              "private": true, "defaultBranch": "trunk", "pushedAt": null }
        ] }
        """

    @Test func readsTheAccount() throws {
        let github = try decode(AccountResponse.self, Self.account).github
        #expect(github.id == "583231")
        #expect(github.login == "octocat")
        #expect(github.name == "The Octocat")
        #expect(github.avatarUrl == "https://avatars.githubusercontent.com/u/583231?v=4")
    }

    @Test func anAccountWithoutAProfileNameStillReads() throws {
        let text = #"{ "github": { "id": "1", "login": "octocat", "name": null, "avatarUrl": "https://a.test/1" } }"#
        #expect(try decode(AccountResponse.self, text).github.name == nil)
        let missing = #"{ "github": { "id": "1", "login": "octocat", "avatarUrl": "https://a.test/1" } }"#
        #expect(try decode(AccountResponse.self, missing).github.name == nil)
    }

    @Test func readsTheRepositoriesInTheirOrder() throws {
        let repos = try decode(ListRepositoriesResponse.self, Self.repositories).repositories
        #expect(repos.map(\.name) == ["octocat/hello-world", "octocat/secret"])
        #expect(repos[0].url == "https://github.com/octocat/hello-world")
        #expect(!repos[0].isPrivate)
        #expect(repos[0].defaultBranch == "main")
        #expect(repos[0].pushedAt == Timestamp.date(from: "2026-12-10T14:03:00Z"))
        #expect(repos[1].isPrivate)
        #expect(repos[1].defaultBranch == "trunk")
    }

    @Test func aRepositoryNothingWasPushedToHasNoPushDate() throws {
        let repos = try decode(ListRepositoriesResponse.self, Self.repositories).repositories
        #expect(repos[1].pushedAt == nil)
        let missing = #"{ "repositories": [{ "url": "https://github.com/a/b", "name": "a/b", "private": false, "defaultBranch": "main" }] }"#
        #expect(try decode(ListRepositoriesResponse.self, missing).repositories.first?.pushedAt == nil)
    }

    @Test func anEmptyListReads() throws {
        #expect(try decode(ListRepositoriesResponse.self, #"{ "repositories": [] }"#).repositories.isEmpty)
    }

    @Test func aRepositoryIsTheSameChoiceTheTypedPathMakes() throws {
        let repo = try decode(ListRepositoriesResponse.self, Self.repositories).repositories[0]
        #expect(repo.choice == RepoChoice(pasted: "octocat/hello-world"))
        #expect(repo.id == repo.choice.id)
    }

    @Test func encodesThePrivateKeyAsTheServerNamesIt() throws {
        let repo = try decode(ListRepositoriesResponse.self, Self.repositories).repositories[1]
        let object = try encodedJSON(repo)
        let expected = try json(#"{ "url": "https://github.com/octocat/secret", "name": "octocat/secret", "private": true, "defaultBranch": "trunk" }"#)
        #expect(object == expected)
    }

    @Test func theGitHubFailureCodesAreKnown() throws {
        let error = try decode(ApiError.self, #"{ "error": { "code": "github_unavailable", "message": "GitHub isn't answering." } }"#)
        #expect(error.error.code == .known(.githubUnavailable))
        #expect(error.error.message == "GitHub isn't answering.")
        let missing = try decode(ApiError.self, #"{ "error": { "code": "github_identity_missing", "message": "Sign in again." } }"#)
        #expect(missing.error.code == .known(.githubIdentityMissing))
    }
}
