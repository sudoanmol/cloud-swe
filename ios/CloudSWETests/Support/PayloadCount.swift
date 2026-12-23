import Synchronization

@testable import CloudSWE

/// How many code viewer payloads `body` encodes.
func payloadsEncoded(during body: () async -> Void) async -> Int {
    let count = Mutex(0)
    await CodeViewerPayload.$onEncode.withValue({ count.withLock { $0 += 1 } }, operation: body)
    return count.withLock(\.self)
}
