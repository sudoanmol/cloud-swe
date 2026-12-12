import Foundation
import Observation
import UIKit

/// Who is signed in, for the account card in Settings: the GitHub login and profile picture. Loaded when Settings
/// first appears and kept for the session, so coming back to the tab shows it at once; pull to refresh reads it
/// again. The picture is fetched once per address and held decoded, and its failure only leaves the placeholder.
@Observable
final class AccountStore {
    /// How the picture's bytes are fetched. The real one is `fetchOverNetwork`.
    typealias AvatarFetch = @Sendable (URL) async throws -> Data

    /// The size the card draws it at, in pixels: 52 pt on a 3x screen.
    nonisolated static let avatarPixels = 156

    private(set) var account: Loadable<GitHubAccount> = .loading
    /// Why the newest refresh failed while an account was showing.
    private(set) var failure: ServiceError?
    private(set) var avatar: UIImage?

    private let service: any CloudService
    private let fetchAvatar: AvatarFetch
    /// The address `avatar` was fetched from, or is being fetched from; nil after a failed fetch.
    @ObservationIgnored private var avatarURL: URL?
    @ObservationIgnored private var avatarTask: Task<Void, Never>?

    init(service: any CloudService, fetchAvatar: @escaping AvatarFetch = AccountStore.fetchOverNetwork) {
        self.service = service
        self.fetchAvatar = fetchAvatar
    }

    /// Why the newest refresh failed, whether or not an account is showing.
    var error: ServiceError? {
        if case .failed(let error) = account { error } else { failure }
    }

    /// Reads the account when none is held: what Settings does each time it appears.
    func load() async {
        if account.value == nil { await refresh() }
    }

    func refresh() async {
        if case .failed = account { account = .loading }
        do {
            let github = try await service.account().github
            account = .loaded(github)
            failure = nil
            loadAvatar(of: github)
        } catch is CancellationError {
        } catch {
            let error = ServiceError(thrown: error)
            if account.value == nil { account = .failed(error) } else { failure = error }
        }
    }

    /// Waits for the picture on its way, so a test can look at the result.
    func avatarSettled() async {
        await avatarTask?.value
    }

    /// Starts the picture's fetch unless its address is the one already held or on its way. An address that isn't an
    /// https one leaves the placeholder.
    private func loadAvatar(of github: GitHubAccount) {
        let url = URL(string: github.avatarUrl).flatMap { $0.scheme == "https" ? $0 : nil }
        guard url != avatarURL else { return }
        avatarTask?.cancel()
        avatarURL = url
        avatar = nil
        guard let url else { return }

        let fetch = fetchAvatar
        avatarTask = Task { [weak self] in
            let image = await Self.image(from: url, fetch: fetch)
            guard !Task.isCancelled, let self, self.avatarURL == url else { return }
            self.avatar = image
            // A failed fetch is tried again by the next refresh.
            if image == nil { self.avatarURL = nil }
        }
    }

    @concurrent
    private nonisolated static func image(from url: URL, fetch: AvatarFetch) async -> UIImage? {
        guard let data = try? await fetch(url) else { return nil }
        return ImageDownsampler.downsample(data, shorterSide: avatarPixels)
    }

    /// GitHub's picture host answers a plain GET. The system's shared cache keeps it between launches.
    nonisolated static func fetchOverNetwork(_ url: URL) async throws -> Data {
        let (data, response) = try await URLSession.shared.data(from: url)
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
            throw URLError(.badServerResponse)
        }
        return data
    }
}
