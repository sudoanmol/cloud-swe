import Foundation

/// The words and numbers the session panel shows. Pure, so a test can pin every line it shows.
nonisolated enum SessionPanelText {
    /// The panel's subtitle: the run's status, then the base repository as `owner/repo` (`Done · sudoanmol/bubbles`).
    static func header(_ session: Session) -> String {
        let status = ChatHeaderStatus(session: session, holdsUncertainTool: false).word
        let repo = session.repos.first(where: \.base) ?? session.repos.first
        return [status, repo.map { repoName($0.url) }].compactMap(\.self).joined(separator: " · ")
    }

    static func statusTone(_ session: Session) -> DSStatusTone {
        ChatHeaderStatus(session: session, holdsUncertainTool: false).tone
    }

    /// `sudoanmol/bubbles` for a GitHub URL, and `host/path` elsewhere.
    static func repoName(_ address: String) -> String {
        guard let url = URL(string: address), let host = url.host?.lowercased(), !host.isEmpty else {
            return address
        }
        var parts = url.path.split(separator: "/").map(String.init)
        if let last = parts.last, last.hasSuffix(".git") {
            parts[parts.count - 1] = String(last.dropLast(4))
        }
        if host == "github.com" || host == "www.github.com" {
            let name = parts.suffix(2).joined(separator: "/")
            return name.isEmpty ? host : name
        }
        return ([host] + parts).joined(separator: "/")
    }

    /// What the Changes and Files rows say instead of a count while the sandbox isn't running: the panel reads nothing
    /// then, and opening either row wakes it.
    static func sandboxRowValue(_ state: Open<Workspace.State>) -> String {
        switch state.known {
        case .starting: "Sandbox starting"
        case .waiting: "Waiting for room"
        case .deleted: "Sandbox deleted"
        case .unreachable: "Sandbox unreachable"
        case .running, .stopped, nil: "Sandbox asleep"
        }
    }

    /// `184k tokens · $1.42`.
    static func usage(_ usage: SessionUsage) -> String {
        "\(tokens(usage.totalTokens)) · \(money(usage.cost.total))"
    }

    static func tokens(_ count: Int) -> String {
        let count = max(0, count)
        if count < 1_000 { return "\(count) \(count == 1 ? "token" : "tokens")" }
        if count < 1_000_000 {
            let thousands = Double(count) / 1_000
            if thousands >= 999.95 { return "1M tokens" }
            return "\(oneDecimal(thousands))k tokens"
        }
        return "\(oneDecimal(Double(count) / 1_000_000))M tokens"
    }

    /// `$1.42`; `<$0.01` for a cost above zero and under a cent, so a chat that cost something doesn't read as free.
    static func money(_ amount: Double) -> String {
        if amount > 0, amount < 0.01 { return "<$0.01" }
        return String(format: "$%.2f", max(0, amount))
    }

    private static func oneDecimal(_ value: Double) -> String {
        let rounded = (value * 10).rounded() / 10
        if rounded == rounded.rounded() { return String(Int(rounded)) }
        return String(format: "%.1f", rounded)
    }
}
