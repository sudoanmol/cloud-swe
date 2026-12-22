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

    // MARK: Hosts

    @Test func aSecretSaysWhereItGoes() {
        #expect(EnvironmentRules.hostsSummary([]) == "Not sent anywhere yet")
        #expect(EnvironmentRules.hostsSummary(["sentry.io"]) == "Only sent to sentry.io")
        #expect(EnvironmentRules.hostsSummary(["sentry.io", "us.sentry.io"]) == "Only sent to sentry.io and 1 more")
    }
}
