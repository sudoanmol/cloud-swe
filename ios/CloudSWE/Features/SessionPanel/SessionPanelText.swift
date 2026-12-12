import Foundation

/// The words and numbers the session panel and the background command screens show. Pure, so a test can pin every
/// line the board draws.
nonisolated enum SessionPanelText {
    /// A background command's `checkedAt` is worth saying once it is this old: the sandbox may have paused since.
    static let staleAfter: TimeInterval = 60

    // MARK: The panel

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

    /// The panel's line about a sandbox that isn't running (16c), or nil while it is.
    static func sandboxBanner(_ state: Open<Workspace.State>) -> String? {
        switch state.known {
        case .running: nil
        case .starting: "Sandbox starting"
        case .deleted: "Sandbox deleted"
        case .unreachable: "Sandbox unreachable"
        case .stopped, nil: "Sandbox stopped"
        }
    }

    /// What the Changes and Files rows say instead of a count while the panel doesn't read a sandbox that isn't running.
    static func sandboxRowValue(_ state: Open<Workspace.State>) -> String {
        state.known == .deleted ? "Deleted" : "Asleep"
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
        return String(format: "$%.2f", locale: Locale(identifier: "en_US_POSIX"), max(0, amount))
    }

    /// What the Background commands row says: running first, then how many ended, or nothing while the list is empty.
    static func commandCount(running: Int, ended: Int) -> String? {
        if running > 0 { return "\(running) running" }
        if ended > 0 { return "\(ended) ended" }
        return nil
    }

    static func fileCount(_ count: Int) -> String {
        "\(count) \(count == 1 ? "file" : "files")"
    }

    // MARK: Background commands

    static func isOpen(_ state: BackgroundCommand.State) -> Bool {
        switch state {
        case .starting, .running: true
        case .exited, .lost, .unknown: false
        }
    }

    /// The row's status line: `Running · 12m`, `Finished · exit 0 · 2m ago`, `Lost · we can't tell if it finished`.
    static func commandLine(_ command: BackgroundCommand, asleep: Bool, now: Date) -> String {
        switch command.state {
        case .starting:
            return "Starting"
        case .running(let stopping):
            if stopping { return asleep ? "Stopping when the sandbox wakes" : "Stopping" }
            return "Running · \(elapsed(now.timeIntervalSince(command.startedAt)))"
        case .exited(let exited):
            let ended = ChatAge.elapsed(since: exited.endedAt, now: now).phrase()
            if exited.termination.known == .stopped { return "Stopped · \(ended)" }
            if exited.termination.known == .timeout { return "Timed out · \(ended)" }
            let word = exited.exitCode == 0 ? "Finished" : "Failed"
            return "\(word) · exit \(exited.exitCode) · \(ended)"
        case .lost(let lost):
            return "Lost · \(lost.reason)"
        case .unknown:
            return "Unknown state"
        }
    }

    /// `checked 2m ago`, only while the command is still open and the server's last look is old.
    static func checkedNote(_ command: BackgroundCommand, now: Date) -> String? {
        guard isOpen(command.state), let checkedAt = command.checkedAt,
            now.timeIntervalSince(checkedAt) >= staleAfter
        else { return nil }
        return "checked \(ChatAge.elapsed(since: checkedAt, now: now).phrase())"
    }

    /// The row's second line: the state, and how stale the server's look is when it matters.
    static func commandSubtitle(_ command: BackgroundCommand, asleep: Bool, now: Date) -> String {
        let line = commandLine(command, asleep: asleep, now: now)
        guard let note = checkedNote(command, now: now) else { return line }
        return "\(line) · \(note)"
    }

    static func commandTone(_ command: BackgroundCommand) -> DSStatusTone {
        switch command.state {
        case .starting, .running:
            return .running
        case .exited(let exited):
            if exited.termination.known == .stopped || exited.termination.known == .timeout { return .idle }
            return exited.exitCode == 0 ? .success : .failed
        case .lost:
            return .needsYou
        case .unknown:
            return .idle
        }
    }

    /// The output sheet's first pill: `Exit 0`, `Failed`, `Running`.
    static func statePill(_ command: BackgroundCommand) -> String {
        switch command.state {
        case .starting:
            return "Starting"
        case .running(let stopping):
            return stopping ? "Stopping" : "Running"
        case .exited(let exited):
            if exited.termination.known == .stopped { return "Stopped" }
            if exited.termination.known == .timeout { return "Timed out" }
            return exited.exitCode == 0 ? "Exit 0" : "Exit \(exited.exitCode)"
        case .lost:
            return "Lost"
        case .unknown:
            return "Unknown"
        }
    }

    /// How the output sheet colours its state pill; the view maps it to the design system's tone.
    nonisolated enum PillKind: Sendable {
        case accent, success, error, neutral
    }

    static func statePillKind(_ command: BackgroundCommand) -> PillKind {
        switch command.state {
        case .starting, .running:
            return .accent
        case .exited(let exited):
            if exited.termination.known == .stopped || exited.termination.known == .timeout { return .neutral }
            return exited.exitCode == 0 ? .success : .error
        case .lost, .unknown:
            return .neutral
        }
    }

    /// `14.2 s` under a minute, then `12m`, `1h 4m`.
    static func duration(_ interval: TimeInterval) -> String {
        let seconds = max(0, interval)
        if seconds < 60 {
            return String(format: "%.1f s", locale: Locale(identifier: "en_US_POSIX"), seconds)
        }
        return elapsed(seconds)
    }

    /// `12m`, `45s`, `2h 5m`.
    static func elapsed(_ interval: TimeInterval) -> String {
        let seconds = max(0, interval)
        if seconds < 60 { return "\(Int(seconds.rounded()))s" }
        if seconds < 3_600 { return "\(Int(seconds / 60))m" }
        let hours = Int(seconds / 3_600)
        let minutes = Int((seconds - Double(hours) * 3_600) / 60)
        return minutes == 0 ? "\(hours)h" : "\(hours)h \(minutes)m"
    }

    /// A background command's working directory under the sandbox's home: `~/cloud-swe`.
    static func homePath(_ path: String) -> String {
        if path == "/home/user" { return "~" }
        if path.hasPrefix("/home/user/") { return "~/" + path.dropFirst("/home/user/".count) }
        return path
    }

    /// The folder to show for a command: only one the server sent that isn't the workspace root, where every command
    /// runs without a `cwd` of its own. Nil for the root, which says nothing.
    static func workingFolder(_ path: String) -> String? {
        let parts = path.split(separator: "/").map(String.init)
        let isRoot =
            parts == ["home", "user"] || parts == ["workspace"]
            || (parts.count == 2 && parts[0] == "workspace" && parts[1].count == 36)
        return isRoot ? nil : homePath(path)
    }

    private static func oneDecimal(_ value: Double) -> String {
        let rounded = (value * 10).rounded() / 10
        if rounded == rounded.rounded() { return String(Int(rounded)) }
        return String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), rounded)
    }
}
