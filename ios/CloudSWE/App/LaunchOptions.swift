import SwiftUI

/// Switches read from launch arguments, for the screen gallery and for tests:
/// `-screen chats -state archived -theme mocha -server http://localhost:8787`, or `-sample 1` for the whole app
/// on sample data (`-sample worst` for the data that tries to break every screen).
/// `UserDefaults` reads `-key value` pairs from the arguments by itself.
struct LaunchOptions: Equatable {
    /// A gallery screen to open instead of the app, such as `chats`. `gallery` opens the index of every entry.
    var screen: String?
    /// The state of that screen, such as `archived`. `default` when left out.
    var state: String
    /// Forces a theme. Nil follows the system setting.
    var theme: ColorScheme?
    var server: URL
    /// Runs the app on sample data, with no network and no sign-in. Debug builds only.
    var usesSampleData = false
    /// With `usesSampleData`, the account whose every value is at its worst: `-sample worst`.
    var usesWorstCaseData = false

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
        usesSampleData = defaults.bool(forKey: "sample") || defaults.string(forKey: "sample") == "worst"
        usesWorstCaseData = defaults.string(forKey: "sample") == "worst"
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
