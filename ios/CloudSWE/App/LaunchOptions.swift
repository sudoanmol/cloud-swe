import SwiftUI

/// Switches read from launch arguments, for the screen gallery and for tests:
/// `-screen chats -state archived -theme mocha -server http://localhost:8787`, or `-sample 1` for the whole app
/// on sample data (`-sample worst` for the data that tries to break every screen, `-sample stress` for one chat of
/// 2,000 entries).
/// `UserDefaults` reads `-key value` pairs from the arguments by itself.
struct LaunchOptions: Equatable {
    /// A gallery screen to open instead of the app, such as `chats`. `gallery` opens the index of every entry.
    var screen: String?
    /// The state of that screen, such as `archived`. `default` when left out.
    var state: String
    /// Forces a theme. Nil follows the system setting.
    var theme: ColorScheme?
    var server: URL
    /// Runs the app on this sample account, with no network and no sign-in. Debug builds only.
    var sample: SampleAccount?

    enum SampleAccount: Equatable {
        /// `-sample 1`: the sample chats.
        case chats
        /// `-sample worst`: every value at its worst.
        case worstCase
        /// `-sample stress`: one chat as long as the app holds.
        case stress
    }

    init(defaults: UserDefaults = .standard) {
        screen = defaults.string(forKey: "screen")
        state = defaults.string(forKey: "state") ?? "default"
        theme = switch defaults.string(forKey: "theme") {
        case "latte", "light": .light
        case "mocha", "dark": .dark
        default: nil
        }
        #if DEBUG
        server = defaults.string(forKey: "server").flatMap(URL.init(string:)) ?? AppConfig.defaultServer
        sample = switch defaults.string(forKey: "sample") {
        case "worst": .worstCase
        case "stress": .stress
        default: defaults.bool(forKey: "sample") ? .chats : nil
        }
        #else
        server = AppConfig.defaultServer
        #endif
    }

    static let current = LaunchOptions()

    /// True when the app is only the host of a unit test run.
    static var isHostingTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
    }
}
