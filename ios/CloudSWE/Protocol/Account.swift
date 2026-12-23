import Foundation

/// The GitHub account the app is signed in as.
nonisolated struct GitHubAccount: Hashable, Sendable, Codable {
    /// GitHub's numeric user ID, as text.
    let id: String
    /// The username, such as `octocat`.
    let login: String
    /// The profile name. GitHub lets it be empty.
    let name: String?
    /// The profile picture's address.
    let avatarUrl: String
}

/// `GET /v1/account`.
nonisolated struct AccountResponse: Hashable, Sendable, Decodable {
    let github: GitHubAccount
}

/// A repository the GitHub App can reach, so a new chat can clone it.
nonisolated struct AccessibleRepository: Hashable, Sendable, Decodable, Identifiable {
    /// The plain https URL, the same one a new chat sends.
    let url: String
    /// `owner/repo`.
    let name: String
    let isPrivate: Bool

    /// GitHub names ignore case, as `RepoChoice.id` does.
    var id: String { url.lowercased() }

    private enum CodingKeys: String, CodingKey {
        case url, name
        case isPrivate = "private"
    }
}

/// `GET /v1/repositories`: every repository the GitHub App reaches, newest push first. The route has no pages.
nonisolated struct ListRepositoriesResponse: Hashable, Sendable, Decodable {
    let repositories: [AccessibleRepository]
}
