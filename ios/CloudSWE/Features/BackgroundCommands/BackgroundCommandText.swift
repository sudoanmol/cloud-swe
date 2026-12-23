import Foundation

/// The words and numbers the background command screens show. Pure, so a test can pin every line they show.
nonisolated enum BackgroundCommandText {
    /// A background command's `checkedAt` is worth saying once it is this old: the sandbox may have paused since.
    static let staleAfter: TimeInterval = 60

    /// How a command's state reads and is coloured, in its row and on the output sheet's pill.
    static func look(
        _ command: BackgroundCommand
    ) -> (word: String, dot: DSStatusTone, tone: DSMetadataPill.Tone, symbol: String?) {
        switch command.state {
        case .starting: return ("Starting", .running, .accent, nil)
        case .running(let stopping): return (stopping ? "Stopping" : "Running", .running, .accent, nil)
        case .exited(let exited):
            switch exited.termination.known {
            case .stopped: return ("Stopped", .idle, .neutral, nil)
            case .timeout: return ("Timed out", .idle, .neutral, nil)
            case .exit, nil:
                let word = "Exit \(exited.exitCode)"
                return exited.exitCode == 0 ? (word, .success, .success, "checkmark") : (word, .failed, .error, "xmark")
            }
        case .lost: return ("Lost", .needsYou, .neutral, nil)
        case .unknown: return ("Unknown state", .idle, .neutral, nil)
        }
    }

    /// The row's status line: `12m` while it runs, `Exit 0 · 2m ago`, `Lost · we can't tell if it finished`. The section
    /// says whether it runs.
    static func commandLine(_ command: BackgroundCommand, asleep: Bool, now: Date) -> String {
        let word = look(command).word
        switch command.state {
        case .running(stopping: true): return asleep ? "Stopping when the sandbox wakes" : word
        case .running: return elapsed(now.timeIntervalSince(command.startedAt))
        case .exited(let exited): return "\(word) · \(ChatAge.elapsed(since: exited.endedAt, now: now).phrase())"
        case .lost(let lost): return "\(word) · \(lost.reason)"
        case .starting, .unknown: return word
        }
    }

    /// `checked 2m ago`, only while the command is still open and the server's last look is old.
    static func checkedNote(_ command: BackgroundCommand, now: Date) -> String? {
        guard command.isOpen, let checkedAt = command.checkedAt,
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

    /// `14.2 s` under a minute, then `12m`, `1h 4m`.
    static func duration(_ interval: TimeInterval) -> String {
        let seconds = max(0, interval)
        return seconds < 60 ? String(format: "%.1f s", seconds) : elapsed(seconds)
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
        return WorkspacePaths.belowRoot(parts) == [] ? nil : homePath(path)
    }
}
