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

    /// A row stays on screen while time passes, and is drawn again each minute. What it shows and what VoiceOver
    /// speaks come from the same moment, so they can't disagree.
    @Test func aRowReadAtALaterMomentShowsAndSpeaksThatMoment() {
        let chat = Sample.summary(run: .running("run-1"), updatedAt: Sample.ago(minutes: 1))
        let later = Sample.now.addingTimeInterval(2 * 60)
        let moved = row(chat, isUnread: true).at(later, calendar: calendar, locale: english)
        #expect(moved.time == "3m")
        #expect(moved.accessibilityLabel.hasSuffix("3 minutes ago"))
        #expect(moved == ChatRowContent(chat, isUnread: true, now: later, calendar: calendar, locale: english))
    }

    @Test func anArchivedRowReadADayLaterCountsDownAndWarns() {
        let chat = Sample.summary(archivedAt: Sample.ago(days: 28))
        let made = ChatRowContent(archived: chat, now: Sample.now)
        #expect(made.preview == "Deleted in 2 days")
        #expect(made.previewTone == nil)

        let tomorrow = Sample.now.addingTimeInterval(24 * 60 * 60)
        let moved = made.at(tomorrow)
        #expect(moved.preview == "Deleted tomorrow")
        #expect(moved.previewTone == .failed)
        #expect(moved.time == "29d")
        #expect(moved.accessibilityLabel.contains("Deleted tomorrow"))
        #expect(moved.accessibilityLabel.hasSuffix("archived 29 days ago"))
        #expect(moved == ChatRowContent(archived: chat, now: tomorrow))
    }

    @Test func aRenameIsTrimmedAndCutToTheLimitWithoutSplittingACharacter() {
        #expect(ChatText.renamed("  New name \n") == "New name")
        #expect(ChatText.renamed("   ") == nil)
        let long = String(repeating: "a", count: SessionLimits.title - 1) + "🙂"
        #expect(ChatText.renamed(long) == String(repeating: "a", count: SessionLimits.title - 1))
    }
}
