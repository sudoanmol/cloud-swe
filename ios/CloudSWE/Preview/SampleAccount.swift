#if DEBUG
import Foundation
import UIKit

/// The signed-in account and the repositories the GitHub App reaches, as the sample service answers them.
nonisolated extension Sample {
    static func account(login: String = "sudoanmol", name: String? = "Anmol Hurkat") -> GitHubAccount {
        GitHubAccount(
            id: "583231", login: login, name: name, avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4")
    }

    static func repository(
        _ name: String, isPrivate: Bool = false, defaultBranch: String = "main", pushedAt: Date? = Sample.ago(days: 1)
    ) -> AccessibleRepository {
        AccessibleRepository(
            url: "https://github.com/\(name)", name: name, isPrivate: isPrivate, defaultBranch: defaultBranch,
            pushedAt: pushedAt)
    }

    /// Newest push first, a private one and one nothing was pushed to among them.
    static var repositories: [AccessibleRepository] {
        [
            repository("sudoanmol/cloud-swe", isPrivate: true, pushedAt: ago(minutes: 1)),
            repository("sudoanmol/bubbles", pushedAt: ago(hours: 2)),
            repository("sudoanmol/dotfiles", isPrivate: true, pushedAt: ago(days: 9)),
            repository("sudoanmol/CSE434_Socket_Project", defaultBranch: "master", pushedAt: ago(days: 35)),
            repository("sudoanmol/retry-lab", pushedAt: ago(days: 40)),
            repository("sudoanmol/scoreboard-api", pushedAt: ago(days: 52)),
            repository("sudoanmol/notes", isPrivate: true, pushedAt: ago(days: 80)),
            repository("sudoanmol/empty-repo", pushedAt: nil),
        ]
    }

    /// A stand-in for the profile picture, so the sample app never goes to the network for one.
    static func avatarBytes() -> Data {
        let size = CGSize(width: 160, height: 160)
        let image = UIGraphicsImageRenderer(size: size).image { context in
            let colors = [UIColor.systemTeal.cgColor, UIColor.systemIndigo.cgColor] as CFArray
            let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: nil)
            if let gradient {
                context.cgContext.drawLinearGradient(
                    gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            }
        }
        return image.pngData() ?? Data()
    }
}
#endif
