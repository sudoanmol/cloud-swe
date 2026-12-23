#if DEBUG
import Foundation
import UIKit

/// The signed-in account and the repositories the GitHub App reaches, as the sample service answers them.
nonisolated extension Sample {
    static func account(login: String = "sudoanmol", name: String? = "Anmol Hurkat") -> GitHubAccount {
        GitHubAccount(
            id: "583231", login: login, name: name, avatarUrl: "https://avatars.githubusercontent.com/u/583231?v=4")
    }

    static func repository(_ name: String, isPrivate: Bool = false) -> AccessibleRepository {
        AccessibleRepository(url: "https://github.com/\(name)", name: name, isPrivate: isPrivate)
    }

    /// Newest push first.
    static var repositories: [AccessibleRepository] {
        [
            repository("sudoanmol/cloud-swe", isPrivate: true),
            repository("sudoanmol/bubbles"),
            repository("sudoanmol/dotfiles", isPrivate: true),
            repository("sudoanmol/CSE434_Socket_Project"),
            repository("sudoanmol/retry-lab"),
            repository("sudoanmol/scoreboard-api"),
            repository("sudoanmol/notes", isPrivate: true),
            repository("sudoanmol/empty-repo"),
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
