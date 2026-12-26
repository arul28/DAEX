import AVFoundation

/// The call's short tones, made in memory. The same notes as desktop
/// (`voiceCues.ts`).
@MainActor
final class VoiceCallTones {
  enum Tone { case connect, lookup, ending, disconnect }

  private struct Note {
    var hertz: Double
    var start: Double
    var length: Double
    var peak: Double
  }

  private static let sampleRate = 24_000.0
  private static var cache: [Tone: Data] = [:]
  private var player: AVAudioPlayer?

  func play(_ tone: Tone, enabled: Bool) {
    guard enabled else { return }
    let data = Self.cache[tone] ?? Self.wav(Self.notes(tone))
    Self.cache[tone] = data
    player = try? AVAudioPlayer(data: data)
    player?.play()
  }

  private static func notes(_ tone: Tone) -> [Note] {
    switch tone {
    case .connect: return [Note(hertz: 440, start: 0, length: 0.11, peak: 0.14), Note(hertz: 659.25, start: 0.075, length: 0.14, peak: 0.16)]
    case .lookup: return [Note(hertz: 783.99, start: 0, length: 0.055, peak: 0.08)]
    case .ending: return [Note(hertz: 587.33, start: 0, length: 0.16, peak: 0.12)]
    case .disconnect: return [Note(hertz: 659.25, start: 0, length: 0.09, peak: 0.12), Note(hertz: 440, start: 0.065, length: 0.14, peak: 0.12)]
    }
  }

  private static func wav(_ notes: [Note]) -> Data {
    let length = (notes.map { $0.start + $0.length }.max() ?? 0) + 0.02
    var samples = [Double](repeating: 0, count: Int(length * sampleRate))
    for note in notes {
      let first = Int(note.start * sampleRate)
      let count = Int(note.length * sampleRate)
      let attack = 0.012 * sampleRate
      for index in 0..<count where first + index < samples.count {
        let position = Double(index)
        let fade = (position - attack) / (Double(count) - attack)
        let envelope: Double = position < attack ? position / attack : pow(0.001, fade)
        let angle: Double = 2 * Double.pi * note.hertz * position / sampleRate
        samples[first + index] += sin(angle) * envelope * note.peak
      }
    }
    var pcm = Data()
    for sample in samples {
      let clipped: Double = max(-1, min(1, sample))
      withUnsafeBytes(of: Int16(clipped * 32_767).littleEndian) { pcm.append(contentsOf: $0) }
    }
    var file = Data()
    func add(_ text: String) { file.append(Data(text.utf8)) }
    func add16(_ value: Int) { withUnsafeBytes(of: UInt16(value).littleEndian) { file.append(contentsOf: $0) } }
    func add32(_ value: Int) { withUnsafeBytes(of: UInt32(value).littleEndian) { file.append(contentsOf: $0) } }
    let rate = Int(sampleRate)
    add("RIFF")
    add32(36 + pcm.count)
    add("WAVEfmt ")
    add32(16)
    // Plain samples, one channel, 16 bits.
    add16(1)
    add16(1)
    add32(rate)
    add32(rate * 2)
    add16(2)
    add16(16)
    add("data")
    add32(pcm.count)
    file.append(pcm)
    return file
  }
}
