import Foundation

/// The voice wave's levels, measured against the room and the speaker instead of a fixed scale. The microphone is
/// read without gain control, so a voice lands anywhere from about -45 to -15 dB: on a fixed scale a soft one barely
/// lifted a bar. The meter takes the quietest sound lately as the room and the loudest as the voice, and places each
/// moment between the two. It gives one level per `slot` of audio however long the buffers are, so the wave moves at
/// the same speed on every device.
nonisolated struct VoiceMeter: Sendable {
    /// How much audio one bar of the wave stands for.
    static let slot: TimeInterval = 0.09
    /// How far over the room a sound must be before a bar lifts, so the room's own flutter stays flat.
    static let margin: Float = 6
    /// The least distance between the room and a full bar. Without it a whisper, or the room alone, would fill the wave.
    static let minimumSpan: Float = 20
    /// How fast the room's level may rise, in dB a second. It falls at once: a pause between words is the room.
    static let roomRise: Float = 0.5
    /// How fast the voice's peak sinks, in dB a second, so one cough doesn't flatten what follows.
    static let peakFall: Float = 1.5

    private var power: Float = 0
    private var frames = 0
    private var room: Float = -50
    private var peak: Float = minimumSpan

    /// Takes a buffer, as the sum of its samples' squares, and returns a level once a slot's worth of audio is in.
    mutating func hear(power: Float, frames: Int, sampleRate: Double) -> Double? {
        guard frames > 0, sampleRate > 0 else { return nil }
        self.power += power
        self.frames += frames
        let seconds = Double(self.frames) / sampleRate
        guard seconds >= Self.slot else { return nil }
        let loudness = sqrt(self.power / Float(self.frames))
        self.power = 0
        self.frames = 0
        return level(decibels: 20 * log10(max(loudness, 0.000_001)), seconds: seconds)
    }

    /// One moment's loudness as a level from 0 (the room) to 1 (the loudest the voice has been lately).
    mutating func level(decibels: Float, seconds: TimeInterval) -> Double {
        room = max(min(decibels, room + Self.roomRise * Float(seconds)), -80)
        let over = max(0, decibels - room - Self.margin)
        peak = max(over, peak - Self.peakFall * Float(seconds), Self.minimumSpan)
        return Double(min(1, over / peak))
    }
}
