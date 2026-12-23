import SwiftUI
import Testing

@testable import CloudSWE

struct LaunchOptionsTests {
    /// What the app reads from these launch arguments, given as `-key value` pairs.
    private func options(_ arguments: [String: String]) throws -> LaunchOptions {
        let suite = "launch-options-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        for (key, value) in arguments { defaults.set(value, forKey: key) }
        return LaunchOptions(defaults: defaults)
    }

    @Test func aScreenAStateAndAThemeOpenOneGalleryEntry() throws {
        let archived = try options(["screen": "chats", "state": "archived", "theme": "mocha"])
        #expect(archived.screen == "chats")
        #expect(archived.state == "archived")
        #expect(try options(["screen": "chats"]).state == "default")
        #expect(try ["latte", "light", "mocha", "dark"].map { try options(["theme": $0]).theme } == [.light, .light, .dark, .dark])
        #expect(try options([:]).screen == nil)
        #expect(try options([:]).theme == nil)
        #expect(GalleryCatalog.entry(screen: "chats", state: "archived") != nil)
        #expect(Set(GalleryCatalog.all.map(\.id)).count == GalleryCatalog.all.count, "two entries share a name")
    }

    @Test func aSampleOrAServerReplacesTheRealOne() throws {
        #expect(try options(["sample": "1"]).sample == .chats)
        #expect(try options(["sample": "worst"]).sample == .worstCase)
        #expect(try options(["sample": "stress"]).sample == .stress)
        #expect(try options([:]).sample == nil)
        #expect(try options(["server": "http://127.0.0.1:9999"]).server.absoluteString == "http://127.0.0.1:9999")
        #expect(try options([:]).server == AppConfig.defaultServer)
    }
}

struct AppLaunchTests {
    /// A signed-in Simulator must make no calls to the real server while the tests run.
    @Test func theAppShowsNothingUnderTests() throws {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let screen = try #require(scene.windows.first?.rootViewController?.view)
        #expect(screen.layer.sublayers == nil)
    }

    @Test func theSystemsBarsAreSetInAllo() {
        let bar = UINavigationBar.appearance()
        let label = UITabBarItem.appearance().titleTextAttributes(for: .normal)
        for attributes in [bar.titleTextAttributes, bar.largeTitleTextAttributes, label] {
            #expect((attributes?[.font] as? UIFont)?.familyName == "Allo")
        }
    }
}

/// What the build says about itself, which nothing in the code repeats.
struct AppBundleTests {
    private let info = Bundle.main.infoDictionary ?? [:]

    @Test func isAnIPhoneAppCalledCloudSWE() {
        #expect(info["CFBundleDisplayName"] as? String == "Cloud SWE")
        #expect(Bundle.main.bundleIdentifier == "com.anmolhurkat.CloudSWE")
        #expect(info["UIDeviceFamily"] as? [Int] == [1])
        #expect(info["MinimumOSVersion"] as? String == "27.2")
        #expect(Set(info["UISupportedInterfaceOrientations"] as? [String] ?? []) == [
            "UIInterfaceOrientationPortrait", "UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight",
        ])
    }

    @Test func opensTheLinksSignInAndChatsUse() {
        let types = info["CFBundleURLTypes"] as? [[String: Any]] ?? []
        let schemes = types.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
        #expect(schemes == ["com.anmolhurkat.cloudswe"])
        #expect(ChatDeepLink.session(in: URL(string: "\(schemes[0]):/chat/abc")!) == SessionID("abc"))
        #expect(AppConfig.linkScheme == schemes[0])
        #expect(AppConfig.signInRedirect.absoluteString == "\(schemes[0]):/sign-in")
    }

    @Test func talksToThisMachineUnlessBuiltForAServer() {
        #expect(AppConfig.defaultServer.absoluteString == "http://localhost:8787")
    }

    @Test func saysWhyDictationListens() {
        let microphone = info["NSMicrophoneUsageDescription"] as? String
        #expect(microphone?.hasSuffix("Audio is turned into text on this iPhone and is never sent anywhere.") == true)
        let speech = info["NSSpeechRecognitionUsageDescription"] as? String
        #expect(speech?.contains("into text on this iPhone") == true)
    }
}
