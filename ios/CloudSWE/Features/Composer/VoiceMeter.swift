import Foundation

/// The voice wave's levels, measured against the room and the speaker instead of a fixed scale. The microphone is
/// read without gain control, so a voice lands anywhere from about -45 to -15 dB. The meter takes the quietest sound
/// lately as the room and the loudest as a full bar, and draws every moment as its share of that, the way a
/// recorder's wave does: half as loud is half as tall. A voice's syllables differ by 10 dB and more, so the bars
/// differ in height instead of all standing full, and a pause falls to nothing. It gives one level per `slot` of
/// audio however long the buffers are, so the wave moves at the same speed on every device.
nonisolated struct VoiceMeter: Sendable {
    /// How much audio one bar of the wave stands for.
    static let slot: TimeInterval = 0.06
    /// How far over the room a sound must be before a bar lifts, so the room's own flutter stays flat.
    static let margin: Float = 6
    /// The least distance between the room and a full bar. Without it a whisper, or the room alone, would fill the wave.
    static let minimumSpan: Float = 20
    /// How fast the room's level may rise, in dB a second. It falls at once: a pause between words is the room.
    static let roomRise: Float = 0.5
    /// How fast the voice's peak sinks, in dB a second, so one cough doesn't flatten what follows for long.
    static let peakFall: Float = 4

    private var power: Float = 0
    private var frames = 0
    private var room: Float = -50
    private var peak: Float = -80

    /// Takes the microphone's samples and returns a level for each slot of audio they complete. A slot is a whole
    /// number of samples, so the levels keep time with the clock however the samples are cut into buffers.
    mutating func hear(_ samples: [Float], sampleRate: Double) -> [Double] {
        let perSlot = Int((sampleRate * Self.slot).rounded())
        guard perSlot > 0 else { return [] }
        var levels: [Double] = []
        for sample in samples {
            power += sample * sample
            frames += 1
            guard frames == perSlot else { continue }
            let loudness = sqrt(power / Float(frames))
            power = 0
            frames = 0
            levels.append(level(decibels: 20 * log10(max(loudness, 0.000_001)), seconds: Self.slot))
        }
        return levels
    }

    /// One moment's loudness as a level from 0 (the room) to 1 (the loudest the voice has been lately).
    mutating func level(decibels: Float, seconds: TimeInterval) -> Double {
        room = max(min(decibels, room + Self.roomRise * Float(seconds)), -80)
        peak = max(decibels, peak - Self.peakFall * Float(seconds), room + Self.minimumSpan)
        let floor = Self.amplitude(room + Self.margin)
        let share = (Self.amplitude(decibels) - floor) / (Self.amplitude(peak) - floor)
        return Double(min(max(share, 0), 1))
    }

    private static func amplitude(_ decibels: Float) -> Float {
        pow(10, decibels / 20)
    }
}
