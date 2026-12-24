import CoreMedia
import Foundation
import ScreenCaptureKit

/// One full-display stream's system output, never a microphone or window share.
/// Wire format is mono 24 kHz signed PCM16LE. Each packet can be played
/// independently, so congestion can drop audio without breaking the video.
final class PhysicalScreenAudio: NSObject, SCStreamOutput {
    private let deliver: (Data) -> Void

    init(deliver: @escaping (Data) -> Void) {
        self.deliver = deliver
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio else { return }
        consume(sample)
    }

    // The audio output queue is serial. Keep a short tail so even a brief
    // sound primes the phone's playback buffer. Don't spend 512 kbit/s on
    // base64 PCM while the desktop is silent.
    private static let tailBytes = 24_000 * 2 * 120 / 1_000
    private var silenceRemaining = 0

    func consume(_ sample: CMSampleBuffer) {
        guard CMSampleBufferDataIsReady(sample),
              let format = CMSampleBufferGetFormatDescription(sample),
              let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
              asbd.mFormatID == kAudioFormatLinearPCM,
              asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0,
              asbd.mBitsPerChannel == 32, asbd.mChannelsPerFrame == 1,
              asbd.mSampleRate == 24000 || asbd.mSampleRate == 48000 else { return }
        let count = CMSampleBufferGetNumSamples(sample)
        guard count > 0, count <= Int(asbd.mSampleRate / 10) else { return }
        var floats = [Float](repeating: 0, count: count)
        let status = floats.withUnsafeMutableBytes { raw in
            var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
                mNumberChannels: 1, mDataByteSize: UInt32(raw.count), mData: raw.baseAddress
            ))
            return CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(count), into: &list)
        }
        guard status == noErr else { return }
        let bytes = Self.pcm(floats, downsample: asbd.mSampleRate == 48000)
        guard !bytes.isEmpty else { return }
        if bytes.contains(where: { $0 != 0 }) {
            silenceRemaining = Self.tailBytes
        } else {
            guard silenceRemaining > 0 else { return }
            silenceRemaining -= bytes.count
        }
        deliver(bytes)
    }

    static func pcm(_ samples: [Float], downsample: Bool) -> Data {
        let step = downsample ? 2 : 1
        var pcm = [Int16]()
        pcm.reserveCapacity(samples.count / step)
        for index in 0..<(samples.count / step) {
            let x = downsample ? (samples[index * 2] + samples[index * 2 + 1]) * 0.5 : samples[index]
            let clamped = x.isFinite ? min(1, max(-1, x)) : 0
            pcm.append(Int16((clamped * 32767).rounded()).littleEndian)
        }
        return pcm.withUnsafeBytes { Data($0) }
    }
}
