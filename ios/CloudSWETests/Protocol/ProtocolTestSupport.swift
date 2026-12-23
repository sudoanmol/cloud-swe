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
    /// Every field at any depth that isn't null, each with the whole JSON as it would be without it.
    var withoutEachField: [(path: [String], rest: JSONValue)] {
        switch self {
        case .object(let fields):
            fields.flatMap { key, value in
                let inner = value.withoutEachField.map { field in
                    (path: [key] + field.path, rest: JSONValue.object(fields.merging([key: field.rest]) { $1 }))
                }
                return value == .null ? inner : [([key], .object(fields.filter { $0.key != key }))] + inner
            }
        case .array(let items):
            items.indices.flatMap { index in
                items[index].withoutEachField.map { field in
                    (path: ["\(index)"] + field.path, rest: .array(items[..<index] + [field.rest] + items[(index + 1)...]))
                }
            }
        default: []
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
