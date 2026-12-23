import Foundation
import Observation
import UIKit

/// Who is signed in, for the account card in Settings: the GitHub login and profile picture. Both are kept on the
/// phone, and read again when Settings first appears in a launch and on pull to refresh.
@Observable
final class AccountStore {
    /// How the picture's bytes are fetched. The real one is `fetchOverNetwork`.
    typealias AvatarFetch = @Sendable (URL) async throws -> Data

    /// The size the card draws it at, in pixels: 52 pt on a 3x screen.
    nonisolated static let avatarPixels = 156

    /// The picture as it was fetched, with its address.
    nonisolated struct Picture: Codable, Equatable, Sendable {
        let url: URL
        let bytes: Data
    }

    let github: RemoteValue<GitHubAccount>
    private var picture: Picture?

    private let kept: KeptAnswers
    private let fetchAvatar: AvatarFetch
    /// The address the picture was fetched from in this launch, or is being fetched from; nil after a failed fetch.
    @ObservationIgnored private var avatarURL: URL?
    @ObservationIgnored private(set) var avatarTask: Task<Void, Never>?
    /// The image `avatar` drew last, and the picture it is of.
    @ObservationIgnored private(set) var drawn: (picture: Picture, image: UIImage?)?

    init(
        service: any CloudService, kept: KeptAnswers = .none,
        fetchAvatar: @escaping AvatarFetch = AccountStore.fetchOverNetwork
    ) {
        self.kept = kept
        self.fetchAvatar = fetchAvatar
        github = RemoteValue(kept: kept, as: .account) { try await service.account().github }
        if let picture: Picture = kept.read(.picture), picture.url == pictureURL { self.picture = picture }
    }

    /// The card's picture. A kept one is small and already on the phone, so it is drawn when the card first asks,
    /// in the same frame, and not at launch, where the Chats tab waits on it. A fetched one is drawn off the main
    /// thread before it is shown.
    var avatar: UIImage? {
        guard let picture else { return nil }
        if let drawn, drawn.picture == picture { return drawn.image }
        let image = Self.image(from: picture.bytes)
        drawn = (picture, image)
        return image
    }

    /// Reads the account unless the server already answered in this launch: what Settings does each time it appears.
    func load() async {
        if !github.isFresh { await refresh() }
    }

    func refresh() async {
        await github.refresh()
        if github.isFresh, github.error == nil { loadAvatar() }
    }

    /// Starts the picture's fetch unless its address is the one already fetched in this launch or on its way.
    private func loadAvatar() {
        let url = pictureURL
        guard url != avatarURL else { return }
        avatarTask?.cancel()
        avatarURL = url
        // A picture from this address stays up while it is fetched again; one from another is not this account's.
        if let picture, picture.url != url { self.picture = nil }
        guard let url else { return }

        avatarTask = Task { [weak self, fetchAvatar] in
            let bytes = try? await fetchAvatar(url)
            let image = await Self.draw(bytes)
            guard !Task.isCancelled, let self else { return }
            guard let bytes, let image else {
                // A failed fetch is tried again by the next refresh.
                avatarURL = nil
                return
            }
            let fetched = Picture(url: url, bytes: bytes)
            guard fetched != picture else { return }
            drawn = (fetched, image)
            picture = fetched
            kept.write(fetched, as: .picture)
        }
    }

    private var pictureURL: URL? {
        github.value.flatMap { URL(string: $0.avatarUrl) }.flatMap { $0.scheme == "https" ? $0 : nil }
    }

    @concurrent
    private nonisolated static func draw(_ bytes: Data?) async -> UIImage? {
        bytes.flatMap(image)
    }

    private nonisolated static func image(from bytes: Data) -> UIImage? {
        ImageDownsampler.downsample(bytes, shorterSide: avatarPixels)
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
