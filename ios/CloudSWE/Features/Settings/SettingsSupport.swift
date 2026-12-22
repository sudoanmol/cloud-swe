import Foundation

/// What the Appearance row chooses. The raw value is what the app shell reads from `@AppStorage("appearance")`.
nonisolated enum SettingsAppearance: String, CaseIterable, Identifiable, Sendable {
    case system
    case light
    case dark

    static let storageKey = "appearance"
    static let defaultValue = SettingsAppearance.system.rawValue

    var id: String { rawValue }

    var title: String {
        switch self {
        case .system: "System"
        case .light: "Light"
        case .dark: "Dark"
        }
    }
}

/// The defaults a new chat starts with. The model picker writes the same two keys, so Settings and New chat
/// always show one choice. A new chat starts on Opus 5.6 at Medium effort.
nonisolated enum SettingsDefaults {
    static let modelKey = "defaultModel"
    static let effortKey = "defaultEffort"
    static let model = ModelID.opus.rawValue
    static let effort = ThinkingEffort.medium.rawValue

    /// "Opus 5.6 · Medium", or the stored raw value when a newer server names a model this build doesn't know.
    static func summary(model: String, effort: String) -> String {
        let modelName = ModelID(rawValue: model)?.displayName ?? model

        guard !effort.isEmpty else { return modelName }

        let effortName = ThinkingEffort(rawValue: effort)?.displayName ?? effort
        return "\(modelName) · \(effortName)"
    }
}

/// The server's messages are written for people and safe to show as they are; these are the app's own for the three
/// failures that carry no server message.
nonisolated extension ServiceError {
    var settingsMessage: String {
        switch self {
        case .api(_, let message, _): message
        case .signedOut: "You're signed out. Sign in again."
        case .noAnswer: "No connection. Check your network and try again."
        case .badAnswer: "The server sent an answer the app couldn't read. Try again."
        }
    }
}

/// The request header a network secret goes in, written as one line: `Authorization: Bearer {key}`. `{base64}` stands
/// for the secret's Base64 instead, as HTTP Basic wants of `user:password`.
nonisolated struct SecretHeader: Hashable, Sendable {
    let name: String
    let format: String

    static let standard = SecretHeader(name: EnvironmentLimits.defaultHeader, format: EnvironmentLimits.defaultFormat)

    var text: String { "\(name): \(format)" }

    init(name: String, format: String) {
        self.name = name
        self.format = format
    }

    /// Nil unless `text` is a header name and a value that holds the secret once.
    init?(_ text: String) {
        guard let match = text.wholeMatch(of: /\s*([!#$%&'*+.^_`|~0-9A-Za-z-]{1,64})\s*:\s*([\x20-\x7e]{1,64}?)\s*/),
            match.2.matches(of: /\{key\}|\{base64\}/).count == 1
        else { return nil }
        self.init(name: String(match.1), format: String(match.2))
    }
}

/// The rules a name, value or host must pass, copied from `protocol/src/environments.ts` so a field can say what is
/// wrong before a round trip. The server checks every one again and its message wins.
nonisolated enum EnvironmentRules {
    /// Names the platform puts in every agent command, so a variable can't shadow them.
    static let reservedNames: Set<String> = [
        "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "SSL_CERT_FILE", "HTTPLIB2_CA_CERTS", "DENO_CERT",
        "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH", "PATH", "HOME", "USER", "SHELL", "PWD",
    ]

    // MARK: Names

    static func variableNameProblem(_ name: String) -> String? {
        nameProblem(name)
    }

    static func secretNameProblem(_ name: String) -> String? {
        nameProblem(name)
    }

    static func environmentNameProblem(_ name: String) -> String? {
        if name.isEmpty { return "Give the environment a name." }

        guard name.wholeMatch(of: /[a-z0-9][a-z0-9-]{0,39}/) != nil else {
            return "Use lowercase letters, digits and dashes, starting with a letter or digit."
        }

        return nil
    }

    private static func nameProblem(_ name: String) -> String? {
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

    // MARK: Header

    static func headerProblem(_ text: String) -> String? {
        guard SecretHeader(text) == nil else { return nil }

        return "Write the header with {key} where the secret goes, as in \(SecretHeader.standard.text)."
    }

    // MARK: Hosts

    static func hostsProblem(_ hosts: [String]) -> String? {
        if hosts.isEmpty { return "Add at least one host." }

        if hosts.count > EnvironmentLimits.hosts {
            return "Use \(EnvironmentLimits.hosts) hosts or fewer."
        }

        if Set(hosts).count != hosts.count { return "Each host can only appear once." }

        for host in hosts {
            if EnvironmentLimits.excludedHosts.contains(host) {
                return "A network secret can't be sent to \(host). Use the API's own host name."
            }

            if !isHostName(host) { return "Use a lowercase host name such as api.example.com." }
        }

        return nil
    }

    /// A lowercase DNS name with at least one dot: no IP literal, port, wildcard, localhost or excluded host.
    static func isHostName(_ host: String) -> Bool {
        guard !host.isEmpty, host.utf8.count <= EnvironmentLimits.hostLength else { return false }

        guard
            host.wholeMatch(
                of: /[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+/
            ) != nil
        else { return false }

        let labels = host.split(separator: ".")
        guard labels.count >= 2, let last = labels.last else { return false }

        // A numeric final label is an IPv4 literal; no top-level domain is numeric.
        if last.wholeMatch(of: /[0-9]+/) != nil { return false }

        return last != "localhost"
    }

    /// Splits a comma- or whitespace-separated field. Case is kept, so an uppercase host is shown as the problem it is.
    static func hosts(from text: String) -> [String] {
        text.split(whereSeparator: \.isWhitespace).flatMap { part in
            part.split(separator: ",").map(String.init)
        }
    }

    static func hostsText(_ hosts: [String]) -> String {
        hosts.joined(separator: ", ")
    }

    /// "Only sent to api.stripe.com", "Only sent to sentry.io and 1 more".
    static func hostsSummary(_ hosts: [String]) -> String {
        guard let first = hosts.first else { return "Sent to no hosts" }

        if hosts.count == 1 { return "Only sent to \(first)" }

        return "Only sent to \(first) and \(hosts.count - 1) more"
    }
}
