import Foundation

/// `GET /v1/sessions/:id/device`: the cloud device the chat's agent drives. `off` covers a device never started,
/// still starting or ended. The server asks the device's provider on each read, so read it when the panel or the
/// Device sheet shows and never poll it.
nonisolated enum Device: Hashable, Sendable, Codable {
    case off
    case live(Live)
    case unknown(UnknownVariant)

    struct Live: Hashable, Sendable, Codable {
        let stream: DeviceStream
        /// The provider's name for the hardware, such as "iPhone 17 Pro".
        let model: String?

        private enum CodingKeys: String, CodingKey { case stream, model }

        init(stream: DeviceStream, model: String?) {
            self.stream = stream
            self.model = model
        }

        func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(stream, forKey: .stream)
            // Nullable, not optional: always written.
            try container.encode(model, forKey: .model)
        }
    }

    var isLive: Bool {
        if case .live = self { true } else { false }
    }

    init(from decoder: any Decoder) throws {
        let state = try decoder.unionTag("state")
        switch state {
        case "off": self = .off
        case "live": self = .live(try Live(from: decoder))
        default: self = .unknown(try UnknownVariant(from: decoder, tag: state))
        }
    }

    func encode(to encoder: any Encoder) throws {
        switch self {
        case .off:
            try encoder.encodeUnionTag("off", as: "state")
        case .live(let live):
            try live.encode(to: encoder)
            try encoder.encodeUnionTag("live", as: "state")
        case .unknown(let variant):
            try variant.encode(to: encoder)
        }
    }
}

/// How to play the device's screen. The address is a capability with no other credential and stops answering when
/// the device does: never keep it, and read the device again when the stream ends.
nonisolated enum DeviceStream: Hashable, Sendable, Codable {
    /// WebRTC's standard receive handshake: POST an SDP offer to the address, apply the answer.
    case whep(URL)
    case unknown(UnknownVariant)

    private enum CodingKeys: String, CodingKey { case url }

    init(from decoder: any Decoder) throws {
        let kind = try decoder.unionTag("protocol")
        switch kind {
        case "whep":
            self = .whep(try decoder.container(keyedBy: CodingKeys.self).decode(URL.self, forKey: .url))
        default: self = .unknown(try UnknownVariant(from: decoder, tag: kind))
        }
    }

    func encode(to encoder: any Encoder) throws {
        switch self {
        case .whep(let url):
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(url, forKey: .url)
            try encoder.encodeUnionTag("whep", as: "protocol")
        case .unknown(let variant):
            try variant.encode(to: encoder)
        }
    }
}
