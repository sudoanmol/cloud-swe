import Foundation

/// A response enum that a newer server may extend. `Known` is the closed set this app was built with, the same type
/// a request uses; a value outside it is kept as `.unknown` with its raw string and encodes back as that string.
///
/// Switch over it with `case .known(.running)` (exhaustive over the known cases) and `case .unknown(let raw)`, or
/// compare `value.known == .running`.
nonisolated enum Open<Known: RawRepresentable & Hashable & Sendable>: Hashable, Sendable, Codable
where Known.RawValue == String {
    case known(Known)
    case unknown(String)

    init(_ known: Known) { self = .known(known) }

    /// Always `.known` when the string names a known case, so two values with the same raw string are equal.
    init(rawValue: String) {
        self = Known(rawValue: rawValue).map(Open.known) ?? .unknown(rawValue)
    }

    var rawValue: String {
        switch self {
        case .known(let value): value.rawValue
        case .unknown(let raw): raw
        }
    }

    var known: Known? {
        if case .known(let value) = self { value } else { nil }
    }

    init(from decoder: any Decoder) throws {
        self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

/// A variant of a tagged union that this app doesn't know: its tag, and the whole object so it encodes back as it came.
nonisolated struct UnknownVariant: Hashable, Sendable {
    let tag: String
    let json: JSONValue

    init(tag: String, json: JSONValue) {
        self.tag = tag
        self.json = json
    }

    init(from decoder: any Decoder, tag: String) throws {
        self.init(tag: tag, json: try JSONValue(from: decoder))
    }

    func encode(to encoder: any Encoder) throws {
        try json.encode(to: encoder)
    }
}

/// The coding key a union's tag is read from (`kind`, `state`, `source`, `field`).
nonisolated struct TagKey: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }

    init(_ name: String) { stringValue = name }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { nil }
}

nonisolated extension Decoder {
    /// The tag of a tagged union, such as `"running"` from `{ "kind": "running", … }`.
    func unionTag(_ key: String) throws -> String {
        try container(keyedBy: TagKey.self).decode(String.self, forKey: TagKey(key))
    }
}

nonisolated extension Encoder {
    /// Writes a union's tag next to the payload's own fields, which were encoded into the same object.
    func encodeUnionTag(_ tag: String, as key: String) throws {
        var container = container(keyedBy: TagKey.self)
        try container.encode(tag, forKey: TagKey(key))
    }
}
