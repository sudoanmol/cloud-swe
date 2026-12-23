import SwiftUI

/// What the Appearance row chooses.
nonisolated enum SettingsAppearance: String, CaseIterable, Identifiable, Sendable {
    case system
    case light
    case dark

    static let storageKey = "appearance"

    var id: Self { self }

    /// Nil follows the system.
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }

    var title: String {
        switch self {
        case .system: "System"
        case .light: "Light"
        case .dark: "Dark"
        }
    }
}

/// The rules a name or value must pass, copied from `protocol/src/environments.ts` so a field can say what is
/// wrong before a round trip. The server checks every one again and its message wins.
nonisolated enum EnvironmentRules {
    /// Names the platform puts in every agent command, so a variable can't shadow them.
    static let reservedNames: Set<String> = [
        "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "SSL_CERT_FILE", "HTTPLIB2_CA_CERTS", "DENO_CERT",
        "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH", "PATH", "HOME", "USER", "SHELL", "PWD",
    ]

    // MARK: Names

    static func environmentNameProblem(_ name: String) -> String? {
        if name.isEmpty { return "Give the environment a name." }

        guard name.wholeMatch(of: /[a-z0-9][a-z0-9-]{0,39}/) != nil else {
            return "Use lowercase letters, digits and dashes, starting with a letter or digit."
        }

        return nil
    }

    /// A variable's or a secret's name.
    static func nameProblem(_ name: String) -> String? {
        if name.isEmpty { return "Give it a name." }

        guard name.wholeMatch(of: /[A-Za-z_][A-Za-z0-9_]{0,127}/) != nil else {
            return "Use letters, digits and underscores, starting with a letter or underscore."
        }

        if name.hasPrefix("CLOUD_SWE_") { return "Names starting with CLOUD_SWE_ are reserved." }
        if reservedNames.contains(name) { return "That name is reserved." }

        return nil
    }

    // MARK: Values

    static func variableValueProblem(_ value: String) -> String? {
        if value.utf8.count > EnvironmentLimits.variableBytes {
            return "That value is too long. Use 4,096 bytes or fewer."
        }

        if value.contains("\0") { return "That value can't contain a null character." }

        return nil
    }

    static func secretValueProblem(_ value: String) -> String? {
        if value.isEmpty { return "Enter the secret's value." }

        if value.utf16.count > EnvironmentLimits.networkSecretLength {
            return "That value is too long. Use 2,048 characters or fewer."
        }

        if value.contains("\n") || value.contains("\r") || value.contains("\0") {
            return "A secret's value can't contain line breaks or null characters."
        }

        return nil
    }

    // MARK: Hosts

    /// "Only sent to api.stripe.com", "Only sent to sentry.io and 1 more".
    static func hostsSummary(_ hosts: [String]) -> String {
        guard let first = hosts.first else { return "Not sent anywhere yet" }

        if hosts.count == 1 { return "Only sent to \(first)" }

        return "Only sent to \(first) and \(hosts.count - 1) more"
    }
}
