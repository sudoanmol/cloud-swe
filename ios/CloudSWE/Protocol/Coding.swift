import Foundation

/// The server's `Timestamp`: ISO 8601 in UTC (`2026-11-16T09:30:00.000Z`), with or without fractional seconds. It is
/// read either way and always written with milliseconds, as the server writes it.
nonisolated enum Timestamp {
    private static let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let whole = Date.ISO8601FormatStyle()

    static func date(from string: String) -> Date? {
        (try? fractional.parse(string)) ?? (try? whole.parse(string))
    }

    static func string(from date: Date) -> String {
        date.formatted(fractional)
    }
}

nonisolated extension JSONDecoder {
    /// The decoder for everything the server sends. Use only this one, so every timestamp is read the same way. One
    /// instance, shared: never change its options.
    static let cloudSWE: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let string = try container.decode(String.self)
            guard let date = Timestamp.date(from: string) else {
                throw DecodingError.dataCorruptedError(
                    in: container, debugDescription: "Not an ISO 8601 timestamp: \(string)")
            }
            return date
        }
        return decoder
    }()
}

nonisolated extension JSONEncoder {
    /// The encoder for every request body and anything the app stores. Keys are sorted, so the same body always
    /// encodes to the same bytes, which a same-ID retry relies on. One instance, shared: never change its options.
    static let cloudSWE: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        encoder.dateEncodingStrategy = .custom { date, encoder in
            var container = encoder.singleValueContainer()
            try container.encode(Timestamp.string(from: date))
        }
        return encoder
    }()
}
