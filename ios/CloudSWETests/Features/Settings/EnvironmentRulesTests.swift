import Foundation
import Testing

@testable import CloudSWE

@Suite struct EnvironmentRulesTests {
    // MARK: Names

    @Test func invalidAndOverlongVariableNamesAreRefused() {
        for invalid in ["", "1ABC", "API-KEY", "API KEY", "API.KEY", "API_KEY\n"] {
            #expect(EnvironmentRules.variableNameProblem(invalid) != nil)
        }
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

    @Test func invalidAndOverlongEnvironmentNamesAreRefused() {
        for invalid in ["", "Staging", "-staging", "staging!", "staging_prod", "a b"] {
            #expect(EnvironmentRules.environmentNameProblem(invalid) != nil)
        }
        #expect(EnvironmentRules.environmentNameProblem(String(repeating: "a", count: 40)) == nil)
        #expect(EnvironmentRules.environmentNameProblem(String(repeating: "a", count: 41)) != nil)
    }

    // MARK: Values

    @Test func variableValueEnforcesByteLimitAndRejectsNul() {
        #expect(EnvironmentRules.variableValueProblem("") == nil)
        #expect(EnvironmentRules.variableValueProblem(String(repeating: "a", count: 4_096)) == nil)
        #expect(EnvironmentRules.variableValueProblem(String(repeating: "a", count: 4_097)) != nil)
        #expect(EnvironmentRules.variableValueProblem("a\0b") != nil)
    }

    @Test func secretValueIsRequiredOneLineAndBounded() {
        #expect(EnvironmentRules.secretValueProblem("sk_live_123") == nil)
        #expect(EnvironmentRules.secretValueProblem("") != nil)
        #expect(EnvironmentRules.secretValueProblem("a\nb") != nil)
        #expect(EnvironmentRules.secretValueProblem("a\rb") != nil)
        #expect(EnvironmentRules.secretValueProblem("a\0b") != nil)
        #expect(EnvironmentRules.secretValueProblem(String(repeating: "a", count: 2_048)) == nil)
        #expect(EnvironmentRules.secretValueProblem(String(repeating: "a", count: 2_049)) != nil)
    }

    // MARK: Header

    @Test(arguments: [
        ("Authorization: Bearer {key}", "Authorization", "Bearer {key}"),
        ("X-Api-Key:{key}", "X-Api-Key", "{key}"),
        ("  Authorization : Basic {base64} ", "Authorization", "Basic {base64}"),
    ])
    func aHeaderLineNamesTheHeaderAndWhereTheSecretGoes(text: String, name: String, format: String) {
        #expect(SecretHeader(text) == SecretHeader(name: name, format: format))
        #expect(EnvironmentRules.headerProblem(text) == nil)
    }

    @Test(arguments: ["", "Authorization", "Authorization: Bearer", "Bearer {key}", "A B: {key}", "X: {key} {key}"])
    func aHeaderLineWithoutANameOrTheSecretIsRefused(text: String) {
        #expect(EnvironmentRules.headerProblem(text) != nil)
    }

    // MARK: Hosts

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

    @Test func hostListEnforcesCapUniquenessAndLength() {
        let hosts = (0..<8).map { "api\($0).example.com" }
        #expect(EnvironmentRules.hostsProblem(hosts) == nil)
        #expect(EnvironmentRules.hostsProblem(hosts + ["api8.example.com"]) != nil)
        #expect(EnvironmentRules.hostsProblem(["api.stripe.com", "api.stripe.com"]) != nil)

        let label = String(repeating: "a", count: 63)
        let long = [label, label, label, label].joined(separator: ".")
        #expect(long.utf8.count > EnvironmentLimits.hostLength)
        #expect(EnvironmentRules.hostsProblem([long]) != nil)
    }

    @Test func aHostFieldSplitsOnCommasAndWhitespaceAndRoundTrips() {
        let text = "api.stripe.com, sentry.io\nus.sentry.io  \t api.example.com"
        #expect(
            EnvironmentRules.hosts(from: text) == [
                "api.stripe.com", "sentry.io", "us.sentry.io", "api.example.com",
            ]
        )
        #expect(EnvironmentRules.hosts(from: "api.stripe.com,, ") == ["api.stripe.com"])

        let hosts = ["sentry.io", "us.sentry.io"]
        #expect(EnvironmentRules.hosts(from: EnvironmentRules.hostsText(hosts)) == hosts)
    }
}
