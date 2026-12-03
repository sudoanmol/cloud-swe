import Foundation
import Testing

@testable import CloudSWE

/// JSON as a value, so tests compare objects rather than strings.
func json(_ text: String) throws -> JSONValue {
    try JSONDecoder.cloudSWE.decode(JSONValue.self, from: Data(text.utf8))
}

/// What a value encodes to through the app's encoder.
func encodedJSON(_ value: some Encodable) throws -> JSONValue {
    try JSONDecoder.cloudSWE.decode(JSONValue.self, from: JSONEncoder.cloudSWE.encode(value))
}

func decode<T: Decodable>(_ type: T.Type, _ text: String) throws -> T {
    try JSONDecoder.cloudSWE.decode(type, from: Data(text.utf8))
}

extension JSONValue {
    /// The same JSON without null-valued keys: the app leaves out a nil it encodes, where the server writes null.
    var withoutNulls: JSONValue {
        switch self {
        case .object(let fields): .object(fields.filter { $0.value != .null }.mapValues(\.withoutNulls))
        case .array(let items): .array(items.map(\.withoutNulls))
        default: self
        }
    }
}

/// The path to the first `.unknown` case anywhere inside `value`, an `Open` value or a union variant, or nil.
/// A fixture holds only known values, so finding one means a tag or raw value is misspelled in the models.
func firstUnknown(in value: Any, path: String = "") -> String? {
    let mirror = Mirror(reflecting: value)
    for child in mirror.children {
        let childPath = path + "." + (child.label ?? "?")
        if mirror.displayStyle == .enum, child.label == "unknown" { return childPath }
        if let found = firstUnknown(in: child.value, path: childPath) { return found }
    }
    return nil
}
