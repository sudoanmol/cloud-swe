import SwiftUI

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
            levels.append(level(decibels: 20 * log10(max(loudness, 0.000_001))))
        }
        return levels
    }

    /// One slot's loudness as a level from 0 (the room) to 1 (the loudest the voice has been lately).
    mutating func level(decibels: Float) -> Double {
        room = max(min(decibels, room + Self.roomRise * Float(Self.slot)), -80)
        peak = max(decibels, peak - Self.peakFall * Float(Self.slot), room + Self.minimumSpan)
        let floor = Self.amplitude(room + Self.margin)
        let share = (Self.amplitude(decibels) - floor) / (Self.amplitude(peak) - floor)
        return Double(min(max(share, 0), 1))
    }

    private static func amplitude(_ decibels: Float) -> Float {
        pow(10, decibels / 20)
    }
}

/// What the voice wave has heard: one level per bar, each standing for a `VoiceMeter.slot` of sound, and when that
/// sound began on the clock. The wave is drawn from the clock, not from the levels' arrival, so it runs at one steady
/// pace though the microphone hands its levels over in uneven bursts; the open-source waveform views slide their bars
/// between arrivals the same way. It is read once a frame and observed by nothing, so a level arriving redraws only
/// the wave.
final class DSVoiceWaveTrack {
    /// The most bars kept: more than the widest composer shows.
    static let capacity = 240
    /// How much of each arrival's timing is believed. One late burst barely moves the wave, and a microphone whose
    /// clock runs a little off the phone's is still followed.
    static let follow = 0.05

    private var levels: [Double] = []
    /// When each kept level arrived, for the way its bar springs up.
    private var arrivals: [TimeInterval] = []
    /// How many of the oldest bars were let go.
    private var dropped = 0
    /// The clock time the first bar's sound began at, as the arrivals tell it on average. Nil until one arrives.
    private var origin: TimeInterval?

    /// How many levels have been heard in all.
    var heard: Int { dropped + levels.count }

    /// Takes the next bar's level, from 0 to 1.
    func hear(_ level: Double, at time: TimeInterval = Date.now.timeIntervalSinceReferenceDate) {
        levels.append(min(max(level, 0), 1))
        arrivals.append(time)
        // When the sound began, if this level arrived the moment its bar ended.
        let began = time - Double(heard) * VoiceMeter.slot
        origin = origin.map { $0 + Self.follow * (began - $0) } ?? began
        if levels.count > Self.capacity {
            let extra = levels.count - Self.capacity / 2
            levels.removeFirst(extra)
            arrivals.removeFirst(extra)
            dropped += extra
        }
    }

    /// How many bars of sound have gone by at `time`, with the part of the one under way.
    func head(at time: TimeInterval) -> Double {
        guard let origin else { return Double(heard) }
        return (time - origin) / VoiceMeter.slot
    }

    /// The bar at `index` among everything heard, and how long ago it arrived. Nil for one not heard yet or let go.
    func bar(_ index: Int, at time: TimeInterval) -> (level: Double, age: TimeInterval)? {
        let place = index - dropped
        guard levels.indices.contains(place) else { return nil }
        return (levels[place], time - arrivals[place])
    }
}

/// The voice wave: thin bars that run from right to left at a steady pace, the newest at the right edge. Each bar
/// springs up to its height as its sound is heard and then keeps it, a pause is a row of dots, and the oldest bars
/// fade out at the left edge. Under Reduce Motion it is a still row of dots.
struct DSVoiceWave: View {
    let track: DSVoiceWaveTrack

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let barWidth: CGFloat = 3
    /// From one bar's leading edge to the next one's.
    private static let pitch: CGFloat = 5
    /// A silent bar: a dot.
    private static let dot: CGFloat = 3
    /// A full bar, once it has settled.
    private static let tallest: CGFloat = 30
    /// The wave's height: a full bar and the little it overshoots as it springs up.
    private static let height: CGFloat = 36
    /// How far in from the left edge the bars fade out over.
    private static let fade: CGFloat = 28
    /// How long a bar takes to spring up.
    private static let spring: TimeInterval = 0.24
    /// How many bars in from the right edge a level lands when it arrives on time, so its bar springs up in view.
    private static let lead = 1.5

    var body: some View {
        TimelineView(.animation(paused: reduceMotion)) { timeline in
            Canvas { context, size in
                draw(in: &context, size: size, at: timeline.date.timeIntervalSinceReferenceDate)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: Self.height)
    }

    private func draw(in context: inout GraphicsContext, size: CGSize, at time: TimeInterval) {
        let head = reduceMotion ? 0 : track.head(at: time) + Self.lead
        // Bars come in at the right edge as dots, a little ahead of the sound they stand for.
        let newest = Int((head - 1).rounded(.up))
        let oldest = newest - Int(size.width / Self.pitch) - 1
        for index in oldest...newest {
            let x = size.width - Self.barWidth / 2 - (head - 1 - Double(index)) * Self.pitch
            let bar = reduceMotion ? nil : track.bar(index, at: time)
            let level = bar.map { $0.level * Self.sprung($0.age / Self.spring) } ?? 0
            let height = Self.dot + (Self.tallest - Self.dot) * level
            let rect = CGRect(
                x: x - Self.barWidth / 2, y: (size.height - height) / 2, width: Self.barWidth, height: height)
            // A dot is faint and a bar is solid; between the two the colour comes in with the height.
            let strength = 0.35 + 0.65 * min(1, level / 0.12)
            let edge = min(1, max(0, x / Self.fade))
            context.fill(
                Path(roundedRect: rect, cornerRadius: Self.barWidth / 2),
                with: .color(DSColor.textPrimary.opacity(strength * edge)))
        }
    }

    /// A bar's rise over its spring time, from 0 to 1: fast, a little past its height, then back to it.
    private static func sprung(_ progress: Double) -> Double {
        guard progress < 1 else { return 1 }
        let back = 1.6
        let rest = max(progress, 0) - 1
        return 1 + (back + 1) * rest * rest * rest + back * rest * rest
    }
}
