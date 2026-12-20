import Foundation
import Observation
import UIKit

/// Who is signed in, for the account card in Settings: the GitHub login and profile picture. Both are kept on the
/// phone, so the card shows at once on every launch. They are read again when Settings first appears in a launch and
/// on pull to refresh, and the card changes only if the server or GitHub answers something different. The picture
/// is fetched once per address in a launch and held decoded, and its failure leaves what was showing.
@Observable
final class AccountStore {
    /// How the picture's bytes are fetched. The real one is `fetchOverNetwork`.
    typealias AvatarFetch = @Sendable (URL) async throws -> Data

    /// The size the card draws it at, in pixels: 52 pt on a 3x screen.
    nonisolated static let avatarPixels = 156

    private enum AvatarLoad {
        case idle
        case fetching(url: URL, task: Task<Void, Never>)
        case fetched(url: URL)

        var activeURL: URL? {
            switch self {
            case .idle: nil
            case .fetching(let url, _), .fetched(let url): url
            }
        }
    }

    private var state: Refreshable<GitHubAccount> = .loading
    var account: Loadable<GitHubAccount> { state.loadable }
    /// Why the newest refresh failed while an account was showing.
    var failure: ServiceError? { state.refreshFailure }
    /// Counts the changes of `picture`, so the card redraws when it changes.
    private var pictureChanges = 0

    /// The picture as it was fetched, with its address: what is kept on the phone and compared with the next fetch.
    nonisolated struct Picture: Codable, Equatable, Sendable {
        let url: URL
        let bytes: Data
    }

    private let service: any CloudService
    private let kept: KeptAnswers
    private let fetchAvatar: AvatarFetch
    @ObservationIgnored private var avatarLoad: AvatarLoad = .idle
    /// The picture `avatar` is drawn from.
    @ObservationIgnored private var picture: Picture?
    /// `avatar` as last drawn, and the `pictureChanges` it was drawn at.
    @ObservationIgnored private var drawn: (change: Int, image: UIImage?)?
    /// How many times a kept picture was drawn on the main thread: once, when the card first asks.
    @ObservationIgnored private(set) var keptPictureDraws = 0
    /// True once the server has answered in this launch: until then a kept account is only the last one known.
    @ObservationIgnored private var isFresh = false

    init(
        service: any CloudService, kept: KeptAnswers = .none,
        fetchAvatar: @escaping AvatarFetch = AccountStore.fetchOverNetwork
    ) {
        self.service = service
        self.kept = kept
        self.fetchAvatar = fetchAvatar
        guard let github: GitHubAccount = kept.read(.account) else { return }
        state = .loaded(github)
        if let picture: Picture = kept.read(.picture), picture.url == Self.pictureURL(of: github) {
            self.picture = picture
        }
    }

    /// The card's picture. A kept one is small and already on the phone, so it is drawn when the card first asks,
    /// in the same frame, and not at launch, where the Chats tab waits on it. A fetched one is drawn off the main
    /// thread before it is shown.
    var avatar: UIImage? {
        if let drawn, drawn.change == pictureChanges { return drawn.image }
        let image = picture.flatMap { ImageDownsampler.downsample($0.bytes, shorterSide: Self.avatarPixels) }
        if picture != nil { keptPictureDraws += 1 }
        drawn = (pictureChanges, image)
        return image
    }

    /// Why the newest refresh failed, whether or not an account is showing.
    var error: ServiceError? { state.error }

    /// Reads the account unless the server already answered in this launch: what Settings does each time it appears.
    func load() async {
        if !isFresh { await refresh() }
    }

    func refresh() async {
        if case .failed = state { state = .loading }
        do {
            let github = try await service.account().github
            isFresh = true
            let next: Refreshable<GitHubAccount> = .loaded(github)
            if state != next {
                if state.value != github { kept.write(github, as: .account) }
                state = next
            }
            loadAvatar(of: github)
        } catch is CancellationError {
        } catch {
            let error = ServiceError(thrown: error)
            if let existing = state.value {
                state = .loaded(existing, refreshFailure: error)
            } else {
                state = .failed(error)
            }
        }
    }

    /// Waits for the picture on its way, so a test can look at the result.
    func avatarSettled() async {
        if case .fetching(_, let task) = avatarLoad { await task.value }
    }

    /// Starts the picture's fetch unless its address is the one already fetched in this launch or on its way. An
    /// address that isn't an https one leaves the placeholder.
    private func loadAvatar(of github: GitHubAccount) {
        let url = Self.pictureURL(of: github)
        guard url != avatarLoad.activeURL else { return }
        if case .fetching(_, let task) = avatarLoad { task.cancel() }
        // A picture from this address stays up while it is fetched again; one from another address is not this
        // account's any more.
        if picture?.url != url, picture != nil {
            show(nil, drawn: nil)
        }
        guard let url else {
            avatarLoad = .idle
            return
        }

        let fetch = fetchAvatar
        let task = Task { [weak self] in
            let bytes = try? await fetch(url)
            guard !Task.isCancelled, let self, case .fetching(let current, _) = self.avatarLoad, current == url else {
                return
            }
            let fetched = bytes.map { Picture(url: url, bytes: $0) }
            // The same bytes as the picture showing: nothing to draw again.
            if let fetched, fetched == self.picture {
                self.avatarLoad = .fetched(url: url)
                return
            }
            let image = await Self.image(from: fetched?.bytes)
            guard !Task.isCancelled, case .fetching(let current, _) = self.avatarLoad, current == url else { return }
            guard let fetched, let image else {
                // A failed fetch is tried again by the next refresh.
                self.avatarLoad = .idle
                return
            }
            self.avatarLoad = .fetched(url: url)
            self.show(fetched, drawn: image)
            self.kept.write(fetched, as: .picture)
        }
        avatarLoad = .fetching(url: url, task: task)
    }

    private func show(_ picture: Picture?, drawn image: UIImage?) {
        self.picture = picture
        pictureChanges += 1
        drawn = (pictureChanges, image)
    }

    private nonisolated static func pictureURL(of github: GitHubAccount) -> URL? {
        URL(string: github.avatarUrl).flatMap { $0.scheme == "https" ? $0 : nil }
    }

    @concurrent
    private nonisolated static func image(from bytes: Data?) async -> UIImage? {
        bytes.flatMap { ImageDownsampler.downsample($0, shorterSide: avatarPixels) }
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
