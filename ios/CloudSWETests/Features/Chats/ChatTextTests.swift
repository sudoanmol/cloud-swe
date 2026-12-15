import Foundation
import Testing

@testable import CloudSWE

private let calendar = {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    return calendar
}()
private let english = Locale(identifier: "en_US")

private func recent(_ date: Date) -> ChatAge {
    .recent(date, now: Sample.now, calendar: calendar)
}

struct ChatAgeTests {
    @Test func calendarDayAndWeekCutoffsPickTheRightAgeBucket() {
        // 9:41 now, so ten hours ago was yesterday evening: weekday, not hours.
        guard case .weekday = recent(Sample.ago(hours: 10)) else {
            return #expect(Bool(false), "yesterday evening must be a weekday")
        }
        guard case .weekday = recent(Sample.ago(days: 6)) else {
            return #expect(Bool(false), "six days ago is still a weekday")
        }
        guard case .date = recent(Sample.ago(days: 7)) else {
            return #expect(Bool(false), "seven days ago must switch to a calendar date")
        }
    }
}

struct ChatRowContentTests {
    private func row(_ chat: SessionSummary, isUnread: Bool = false) -> ChatRowContent {
        ChatRowContent(chat, isUnread: isUnread, now: Sample.now, calendar: calendar, locale: english)
    }

    @Test func statusTonePrecedenceAndArchivedDeletionWarning() {
        // Needs-you beats running.
        let needsYou = row(Sample.summary(run: .running("run-1"), openRequests: 2))
        #expect(needsYou.statusTone == .needsYou)
        #expect(needsYou.previewTone == .needsYou)
        #expect(!needsYou.isRunning)
        #expect(needsYou.isEmphasized)

        // Quiet unread gets the unread tone; failed beats unread; read has no tone.
        let unread = row(Sample.summary(), isUnread: true)
        #expect(unread.statusTone == .unread)
        #expect(unread.isEmphasized)
        let read = row(Sample.summary())
        #expect(read.statusTone == nil)
        #expect(!read.isEmphasized)
        let failed = row(Sample.summary(run: Sample.failure()), isUnread: true)
        #expect(failed.statusTone == .failed)

        // Archived rows warn in failure tone only at <= 1 day remaining.
        let archived = [3.0, 29, 30].map { days in
            ChatRowContent(archived: Sample.summary(archivedAt: Sample.ago(days: days)), now: Sample.now)
        }
        #expect(archived.map(\.previewTone) == [nil, .failed, .failed])
        #expect(archived.allSatisfy { $0.statusTone == nil })
    }

    @Test func aRenameIsTrimmedAndCutToTheLimitWithoutSplittingACharacter() {
        #expect(ChatText.renamed("  New name \n") == "New name")
        #expect(ChatText.renamed("   ") == nil)
        let long = String(repeating: "a", count: SessionLimits.title - 1) + "🙂"
        #expect(ChatText.renamed(long) == String(repeating: "a", count: SessionLimits.title - 1))
    }
}
