import Foundation

/// Validation rules for network secret hosts and values, matching `protocol/src/environments.ts` and
/// `EnvironmentLimits`. The server validates again and its error message wins if a request is refused.
nonisolated enum RequestHostRules {
    /// Validates a single host to add, checking format, excluded hosts, duplicates, and the host cap.
    static func newHostProblem(_ rawHost: String, existing: [String]) -> String? {
        let host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
        if host.isEmpty { return "Enter a host name such as api.example.com." }
        if existing.count >= EnvironmentLimits.hosts {
            return "Use \(EnvironmentLimits.hosts) hosts or fewer."
        }
        if existing.contains(host) { return "That host is already in the list." }
        return singleHostProblem(host)
    }

    /// Validates a single host already in the list.
    static func singleHostProblem(_ host: String) -> String? {
        if EnvironmentLimits.excludedHosts.contains(host) {
            return "A network secret can't be sent to \(host). Use the API's own host name."
        }
        if !isValidHostName(host) {
            return "Use a lowercase host name such as api.example.com."
        }
        return nil
    }

    /// Validates the full host list before saving a network secret.
    static func hostsProblem(_ hosts: [String]) -> String? {
        if hosts.isEmpty { return "Add at least one host." }
        if hosts.count > EnvironmentLimits.hosts {
            return "Use \(EnvironmentLimits.hosts) hosts or fewer."
        }
        if Set(hosts).count != hosts.count { return "Each host can only appear once." }
        for host in hosts {
            if let problem = singleHostProblem(host) { return problem }
        }
        return nil
    }

    /// Validates a network secret value before sending. Never logs or echoes the value.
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

    /// A lowercase DNS name with at least one dot: no IPv4 literal, port, wildcard, or `.localhost`.
    static func isValidHostName(_ host: String) -> Bool {
        guard !host.isEmpty, host.utf8.count <= EnvironmentLimits.hostLength else { return false }
        guard
            host.wholeMatch(
                of: /[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+/
            ) != nil
        else { return false }

        let labels = host.split(separator: ".")
        guard labels.count >= 2, let last = labels.last else { return false }
        if last.wholeMatch(of: /[0-9]+/) != nil { return false }
        return last != "localhost"
    }
}

/// Plain error copy for request submission failures. Server API messages pass through verbatim.
nonisolated enum RequestErrorText {
    static func message(for error: any Error) -> String {
        switch ServiceError(thrown: error) {
        case .api(_, let message, _): message
        case .signedOut: "You're signed out. Sign in again."
        case .noAnswer: "No connection. Check your network and try again."
        case .badAnswer: "The server sent an answer the app couldn't read. Try again."
        }
    }
}
