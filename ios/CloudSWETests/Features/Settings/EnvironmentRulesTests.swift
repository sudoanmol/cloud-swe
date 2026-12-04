import Foundation
import Testing

@testable import CloudSWE

@Suite struct EnvironmentRulesTests {
    // MARK: Names

    @Test(arguments: ["API_KEY", "_PRIVATE", "A1", "a"])
    func validNamesPass(_ name: String) {
        #expect(EnvironmentRules.variableNameProblem(name) == nil)
        #expect(EnvironmentRules.secretNameProblem(name) == nil)
    }

    @Test(arguments: ["", "1ABC", "API-KEY", "API KEY", "API.KEY", "API_KEY\n"])
    func invalidNamesAreRefused(_ name: String) {
        #expect(EnvironmentRules.variableNameProblem(name) != nil)
    }

    @Test func aNameLongerThanTheLimitIsRefused() {
        #expect(EnvironmentRules.variableNameProblem(String(repeating: "A", count: 128)) == nil)
        #expect(EnvironmentRules.variableNameProblem(String(repeating: "A", count: 129)) != nil)
    }

    @Test(arguments: EnvironmentRules.reservedNames)
    func reservedNamesAreRefused(_ name: String) {
        #expect(EnvironmentRules.variableNameProblem(name) != nil)
    }

    @Test func theCloudSWEPrefixIsRefused() {
        #expect(EnvironmentRules.variableNameProblem("CLOUD_SWE_TOKEN") != nil)
        #expect(EnvironmentRules.variableNameProblem("cloud_swe_token") == nil)
    }

    @Test(arguments: ["staging", "dev-2", "a", "0"])
    func validEnvironmentNamesPass(_ name: String) {
        #expect(EnvironmentRules.environmentNameProblem(name) == nil)
    }

    @Test(arguments: ["", "Staging", "-staging", "staging!", "staging_prod", "a b"])
    func invalidEnvironmentNamesAreRefused(_ name: String) {
        #expect(EnvironmentRules.environmentNameProblem(name) != nil)
    }

    @Test func anEnvironmentNameStopsAtFortyCharacters() {
        #expect(EnvironmentRules.environmentNameProblem(String(repeating: "a", count: 40)) == nil)
        #expect(EnvironmentRules.environmentNameProblem(String(repeating: "a", count: 41)) != nil)
    }

    // MARK: Values

    @Test func aVariableValueIsLimitedToItsBytes() {
        #expect(EnvironmentRules.variableValueProblem("") == nil)
        #expect(EnvironmentRules.variableValueProblem(String(repeating: "a", count: 4_096)) == nil)
        #expect(EnvironmentRules.variableValueProblem(String(repeating: "a", count: 4_097)) != nil)
    }

    @Test func aVariableValueCannotHoldNul() {
        #expect(EnvironmentRules.variableValueProblem("a\0b") != nil)
    }

    @Test func aSecretValueIsRequiredAndOneLine() {
        #expect(EnvironmentRules.secretValueProblem("sk_live_123") == nil)
        #expect(EnvironmentRules.secretValueProblem("") != nil)
        #expect(EnvironmentRules.secretValueProblem("a\nb") != nil)
        #expect(EnvironmentRules.secretValueProblem("a\rb") != nil)
        #expect(EnvironmentRules.secretValueProblem("a\0b") != nil)
    }

    @Test func aSecretValueStopsAtTheLimit() {
        #expect(EnvironmentRules.secretValueProblem(String(repeating: "a", count: 8_192)) == nil)
        #expect(EnvironmentRules.secretValueProblem(String(repeating: "a", count: 8_193)) != nil)
    }

    // MARK: Hosts

    @Test func validHostsPass() {
        #expect(EnvironmentRules.hostsProblem(["api.stripe.com"]) == nil)
        #expect(EnvironmentRules.hostsProblem(["sentry.io", "us.sentry.io"]) == nil)
        #expect(EnvironmentRules.hostsProblem(["a-b.example.co.uk"]) == nil)
    }

    @Test(arguments: [
        [],
        ["API.stripe.com"],
        ["localhost"],
        ["api.localhost"],
        ["127.0.0.1"],
        ["api.stripe.com:443"],
        ["https://api.stripe.com"],
        ["*.stripe.com"],
        ["api..stripe.com"],
        ["-api.stripe.com"],
        ["api-.stripe.com"],
        ["github.com"],
        ["pypi.org"],
    ])
    func invalidHostsAreRefused(_ hosts: [String]) {
        #expect(EnvironmentRules.hostsProblem(hosts) != nil)
    }

    @Test func hostsAreAtMostTen() {
        let hosts = (0..<10).map { "api\($0).example.com" }
        #expect(EnvironmentRules.hostsProblem(hosts) == nil)
        #expect(EnvironmentRules.hostsProblem(hosts + ["api10.example.com"]) != nil)
    }

    @Test func eachHostAppearsOnce() {
        #expect(EnvironmentRules.hostsProblem(["api.stripe.com", "api.stripe.com"]) != nil)
    }

    @Test func aHostIsAtMostItsLength() {
        let label = String(repeating: "a", count: 63)
        let long = [label, label, label, label].joined(separator: ".")
        #expect(long.utf8.count > EnvironmentLimits.hostLength)
        #expect(EnvironmentRules.hostsProblem([long]) != nil)
    }

    @Test func aHostFieldSplitsOnCommasAndWhitespace() {
        let text = "api.stripe.com, sentry.io\nus.sentry.io  \t api.example.com"
        #expect(
            EnvironmentRules.hosts(from: text) == [
                "api.stripe.com", "sentry.io", "us.sentry.io", "api.example.com",
            ]
        )
        #expect(EnvironmentRules.hosts(from: "api.stripe.com,, ") == ["api.stripe.com"])
    }

    @Test func theHostsSummaryMatchesTheBoard() {
        #expect(EnvironmentRules.hostsSummary(["api.stripe.com"]) == "Only sent to api.stripe.com")
        #expect(EnvironmentRules.hostsSummary(["sentry.io", "us.sentry.io"]) == "Only sent to sentry.io and 1 more")
        #expect(EnvironmentRules.hostsSummary(["a.com", "b.com", "c.com"]) == "Only sent to a.com and 2 more")
        #expect(EnvironmentRules.hostsSummary([]) == "Sent to no hosts")
    }

    @Test func hostsRoundTripThroughTheirField() {
        let hosts = ["sentry.io", "us.sentry.io"]
        #expect(EnvironmentRules.hosts(from: EnvironmentRules.hostsText(hosts)) == hosts)
    }

    // MARK: Settings

    @Test func theDefaultModelSummaryNamesBothChoices() {
        #expect(
            SettingsDefaults.summary(model: ModelID.opus.rawValue, effort: ThinkingEffort.medium.rawValue)
                == "Opus 5.5 · Medium"
        )
        // A raw value this build doesn't know is shown as it came, never hidden.
        #expect(SettingsDefaults.summary(model: "claude-next-9", effort: "turbo") == "claude-next-9 · turbo")
        #expect(SettingsDefaults.summary(model: ModelID.haiku.rawValue, effort: "") == "Haiku 5.5")
    }

    @Test func avatarInitialsComeFromTheName() {
        #expect(SettingsAccount(name: "Anmol Hurkat", login: "sudoanmol").initials == "AH")
        #expect(SettingsAccount(name: "Anmol", login: "sudoanmol").initials == "AN")
        #expect(SettingsAccount(name: "  ", login: "sudoanmol").initials == "?")
    }

    @Test func theAppearanceChoicesReadAsTheBoardDoes() {
        #expect(SettingsAppearance.allCases.map(\.title) == ["System", "Light", "Dark"])
        #expect(SettingsAppearance.defaultValue == "system")
    }

    #if DEBUG
    @Test func everySettingsAndEnvironmentStateIsInTheGallery() {
        func states(_ screen: String) -> Set<String> {
            Set(GalleryCatalog.all.filter { $0.screen == screen }.map(\.state))
        }

        #expect(states("settings") == ["default", "loading", "failed"])
        #expect(states("environment") == ["default", "empty", "loading", "failed"])
    }
    #endif
}
