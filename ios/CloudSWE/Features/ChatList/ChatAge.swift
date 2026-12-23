import Foundation

/// How long ago a chat changed, as the lists and search say it: `1m`, `2h`, `Mon`, `Oct 31`.
nonisolated enum ChatAge: Hashable, Sendable {
    case now
    case minutes(Int)
    case hours(Int)
    case days(Int)
    /// Earlier than today but within the last week.
    case weekday(Date)
    case date(Date, showsYear: Bool)

    private static let minute: TimeInterval = 60
    private static let hour: TimeInterval = 3_600
    private static let day: TimeInterval = 86_400

    /// The age a row of the main list and of search shows: hours for today, then the day it happened on.
    static func recent(_ date: Date, now: Date, calendar: Calendar) -> ChatAge {
        let passed = max(0, now.timeIntervalSince(date))
        if passed < hour { return short(passed) }
        if calendar.isDate(date, inSameDayAs: now) { return .hours(Int(passed / hour)) }
        let from = calendar.startOfDay(for: date)
        let to = calendar.startOfDay(for: now)
        if let days = calendar.dateComponents([.day], from: from, to: to).day, days < 7 { return .weekday(date) }
        return .date(date, showsYear: !calendar.isDate(date, equalTo: now, toGranularity: .year))
    }

    /// The age counted from the moment: an archived row's `3d`, and how old the rows shown offline are.
    static func elapsed(since date: Date, now: Date) -> ChatAge {
        let passed = max(0, now.timeIntervalSince(date))
        if passed < hour { return short(passed) }
        if passed < day { return .hours(Int(passed / hour)) }
        return .days(Int(passed / day))
    }

    private static func short(_ passed: TimeInterval) -> ChatAge {
        passed < minute ? .now : .minutes(Int(passed / minute))
    }

    /// The row's trailing label.
    func label(calendar: Calendar = .current, locale: Locale = .current) -> String {
        switch self {
        case .now: "now"
        case .minutes(let count): "\(count)m"
        case .hours(let count): "\(count)h"
        case .days(let count): "\(count)d"
        case .weekday(let date): Self.style(calendar, locale).weekday(.abbreviated).format(date)
        case .date(let date, let showsYear): Self.format(date, showsYear: showsYear, .abbreviated, calendar, locale)
        }
    }

    /// After a status word: `Finished 2h ago`, `Failed Oct 31`.
    func phrase(calendar: Calendar = .current, locale: Locale = .current) -> String {
        switch self {
        case .now: "just now"
        case .minutes, .hours, .days: "\(label(calendar: calendar, locale: locale)) ago"
        case .weekday, .date: label(calendar: calendar, locale: locale)
        }
    }

    /// In full, for VoiceOver and the offline banner.
    func spoken(calendar: Calendar = .current, locale: Locale = .current) -> String {
        switch self {
        case .now: "just now"
        case .minutes(let count): Self.ago(count, "minute")
        case .hours(let count): Self.ago(count, "hour")
        case .days(let count): Self.ago(count, "day")
        case .weekday(let date): Self.style(calendar, locale).weekday(.wide).format(date)
        case .date(let date, let showsYear): Self.format(date, showsYear: showsYear, .wide, calendar, locale)
        }
    }

    private static func ago(_ count: Int, _ unit: String) -> String {
        "\(count) \(unit)\(count == 1 ? "" : "s") ago"
    }

    private static func style(_ calendar: Calendar, _ locale: Locale) -> Date.FormatStyle {
        Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
    }

    private static func format(
        _ date: Date, showsYear: Bool, _ month: Date.FormatStyle.Symbol.Month, _ calendar: Calendar, _ locale: Locale
    ) -> String {
        let style = style(calendar, locale).month(month).day()
        return showsYear ? style.year().format(date) : style.format(date)
    }
}
