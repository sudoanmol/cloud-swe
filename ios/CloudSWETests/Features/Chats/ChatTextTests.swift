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

private func label(_ date: Date) -> String {
    recent(date).label(calendar: calendar, locale: english)
}

struct ChatAgeTests {
    @Test func theListSaysTheBoardsAges() {
        #expect(label(Sample.ago(minutes: 0.5)) == "now")
        #expect(label(Sample.ago(minutes: 1)) == "1m")
        #expect(label(Sample.ago(hours: 2)) == "2h")
        #expect(label(Sample.ago(days: 2)) == "Mon")
        #expect(label(Sample.ago(days: 4)) == "Sat")
        #expect(label(Sample.ago(days: 18)) == "Oct 31")
        #expect(label(Sample.ago(days: 400)) == "Oct 14, 2025")
    }

    @Test func yesterdayEveningIsADayNotHours() {
        // 9:41 now, so ten hours ago was the evening before.
        #expect(label(Sample.ago(hours: 10)) == "Tue")
    }

    @Test func aWeekAgoIsADateSoItsWeekdayIsNotMistakenForThisWeeks() {
        #expect(label(Sample.ago(days: 6)) == "Thu")
        #expect(label(Sample.ago(days: 7)) == "Nov 11")
    }

    @Test func anArchivedRowCountsDays() {
        #expect(ChatAge.elapsed(since: Sample.ago(days: 3), now: Sample.now).label() == "3d")
        #expect(ChatAge.elapsed(since: Sample.ago(days: 29), now: Sample.now).label() == "29d")
        #expect(ChatAge.elapsed(since: Sample.ago(hours: 5), now: Sample.now).label() == "5h")
    }

    @Test func theOfflineBannerSaysHowOldTheRowsAre() {
        #expect(
            ChatText.offline(since: Sample.ago(minutes: 2), now: Sample.now)
                == "No connection. Showing chats from 2 minutes ago.")
        #expect(
            ChatText.offline(since: Sample.ago(hours: 1), now: Sample.now)
                == "No connection. Showing chats from 1 hour ago.")
        #expect(ChatText.offline(since: Sample.now, now: Sample.now) == "No connection. Showing chats from just now.")
    }

    @Test func theLongPressCardSaysWhereTheWorkStands() {
        func headline(_ chat: SessionSummary) -> String {
            ChatText.headline(chat, now: Sample.now, calendar: calendar, locale: english)
        }
        #expect(
            headline(Sample.summary(repo: "sudoanmol/bubbles", updatedAt: Sample.ago(hours: 2)))
                == "Finished 2h ago · bubbles")
        #expect(
            headline(Sample.summary(run: .running("run-1"), repo: nil, updatedAt: Sample.ago(minutes: 1)))
                == "Running · 1m ago")
        #expect(
            headline(Sample.summary(run: Sample.failure(), repo: nil, updatedAt: Sample.ago(days: 4)))
                == "Failed · Sat")
    }
}

struct ChatRowContentTests {
    private func row(_ chat: SessionSummary, isUnread: Bool = false) -> ChatRowContent {
        ChatRowContent(chat, isUnread: isUnread, now: Sample.now, calendar: calendar, locale: english)
    }

    @Test func aChatWaitingOnYouSaysHowManyRequestsEvenWhileItRuns() {
        let two = row(Sample.summary(run: .running("run-1"), openRequests: 2))
        #expect(two.preview == "Needs you · 2 requests")
        #expect(two.statusTone == .needsYou)
        #expect(two.previewTone == .needsYou)
        #expect(!two.isRunning)
        #expect(two.isEmphasized)
        #expect(row(Sample.summary(openRequests: 1)).preview == "Needs you · 1 request")
    }

    @Test func aRunningChatShowsItsMessageWithAHalo() {
        let content = row(Sample.summary(run: .running("run-1"), updatedAt: Sample.ago(minutes: 1)))
        #expect(content.isRunning)
        #expect(content.statusTone == .running)
        #expect(content.time == "1m")
        #expect(content.repository == "cloud-swe")
        #expect(content.accessibilityLabel.hasPrefix("Running, "))
        #expect(content.accessibilityLabel.hasSuffix("repository cloud-swe, 1 minute ago"))
    }

    @Test func aFailedRunSaysWhy() {
        let content = row(Sample.summary(run: Sample.failure()))
        #expect(content.preview == "Run failed · the model key was rejected")
        #expect(content.statusTone == .failed)
        #expect(!content.isEmphasized)
    }

    @Test func onlyAnUnreadChatThatIsQuietGetsTheBlueDot() {
        let unread = row(Sample.summary(), isUnread: true)
        #expect(unread.statusTone == .unread)
        #expect(unread.isEmphasized)
        let read = row(Sample.summary())
        #expect(read.statusTone == nil)
        #expect(!read.isEmphasized)
        let failed = row(Sample.summary(run: Sample.failure()), isUnread: true)
        #expect(failed.statusTone == .failed)
        #expect(failed.accessibilityLabel.contains("Unread"))
    }

    @Test func archivedRowsCountDownToDeletion() {
        let rows = [3.0, 29, 30].map { days in
            ChatRowContent(archived: Sample.summary(archivedAt: Sample.ago(days: days)), now: Sample.now)
        }
        #expect(rows.map(\.preview) == ["Deleted in 27 days", "Deleted tomorrow", "Deleted today"])
        #expect(rows.map(\.previewTone) == [nil, .failed, .failed])
        #expect(rows.map(\.time) == ["3d", "29d", "30d"])
        #expect(rows.allSatisfy { $0.statusTone == nil })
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
