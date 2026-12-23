import SwiftUI

/// Switches read from launch arguments, for the screen gallery and for tests:
/// `-screen chats -state archived -theme mocha -server http://localhost:8787`, or `-sample 1` for the whole app
/// on sample data (`-sample worst` for the data that tries to break every screen, `-sample stress` for one chat of
/// 2,000 entries).
/// `UserDefaults` reads `-key value` pairs from the arguments by itself.
struct LaunchOptions {
    /// Runs the app on a sample account, with no network and no sign-in.
    enum SampleAccount: String {
        case chats = "1", worstCase = "worst", stress
    }

    static let current = LaunchOptions()

    /// A gallery screen to open instead of the app, such as `chats`. `gallery` opens the index of every entry.
    var screen: String?
    /// The state of that screen, such as `archived`.
    var state = "default"
    /// Forces a theme. Nil follows the setting.
    var theme: ColorScheme?
    var server = AppConfig.defaultServer
    var sample: SampleAccount?

    /// Only a debug build has switches.
    init(defaults: UserDefaults = .standard) {
        #if DEBUG
        screen = defaults.string(forKey: "screen")
        state = defaults.string(forKey: "state") ?? state
        theme = switch defaults.string(forKey: "theme") {
        case "latte", "light": .light
        case "mocha", "dark": .dark
        default: nil
        }
        server = defaults.string(forKey: "server").flatMap(URL.init(string:)) ?? server
        sample = defaults.string(forKey: "sample").flatMap(SampleAccount.init)
        #endif
    }
}
