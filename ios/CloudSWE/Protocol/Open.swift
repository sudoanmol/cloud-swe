import Foundation

/// A response enum that a newer server may extend. `Known` is the closed set this app was built with, the same type
/// a request uses; a value outside it is kept as `.unknown` with its raw string and encodes back as that string.
///
/// Switch over it with `case .known(.running)` (exhaustive over the known cases) and `case .unknown(let raw)`, or
/// compare `value.known == .running`.
nonisolated enum Open<Known: RawRepresentable & Hashable & Sendable>: Hashable, Sendable, RawRepresentable, Codable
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
}
