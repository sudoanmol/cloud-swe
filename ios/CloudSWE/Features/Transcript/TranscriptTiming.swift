import Foundation

/// How long a turn's work took, for "Worked for 2m 14s" and the running turn's "Working for 12s". Only the work counts:
/// a turn is cut into runs at each question's answer and secret's outcome, and the person's wait between two runs is
/// left out.
nonisolated enum TranscriptTiming {
    /// A turn cut at each question's answer and secret's outcome. The agent often stops to wait for one, and the
    /// server starts a new run when it comes, so the person's wait sits between two runs.
    static func runs(of turn: [Entry]) -> [[Entry]] {
        var runs: [[Entry]] = []
        for entry in turn {
            if runs.isEmpty || entry.isServerWritten { runs.append([entry]) } else { runs[runs.count - 1].append(entry) }
        }
        return runs
    }

    /// A run's seconds: from its first message or tool to its last.
    static func seconds(of run: [Entry]) -> Int {
        guard let times = span(run) else { return 0 }
        return max(0, Int(times.upperBound.timeIntervalSince(times.lowerBound).rounded()))
    }

    /// Where the running turn's "Working for …" clock counts from: its newest run's start, moved back by the seconds
    /// its earlier runs worked, so the clock goes on from where they left off without the wait between them.
    static func clockStart(of turn: [Entry]) -> Date? {
        let runs = runs(of: turn)
        guard let start = runs.last?.first?.createdAt else { return nil }
        let earlier = runs.dropLast().reduce(0) { $0 + seconds(of: $1) }
        return start.addingTimeInterval(-TimeInterval(earlier))
    }

    /// When some work began and ended: its oldest and newest message or tool entry. Native records are left out: the
    /// server writes some (a notice after an edit) with a time older than the turn they sit in, which made a finished
    /// turn read "Worked for 0s".
    static func span(_ entries: [Entry]) -> ClosedRange<Date>? {
        let times = entries.compactMap { entry -> Date? in
            switch entry.body {
            case .message, .tool: entry.createdAt
            case .native, .unknown: nil
            }
        }
        guard let start = times.min(), let end = times.max() else { return nil }
        return start...end
    }
}
