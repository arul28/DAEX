// Parakeet Ultra is an offline recognizer. Re-decode only the unfinished
// phrase, never enqueue audio faster than the engine can consume it.
const RATE = 16_000;
const STEP = RATE * 0.32;
const OVERLAP = RATE * 2;
export const MAX_DICTATION_SAMPLES = RATE * 300;

type Result = { raw: string; cleaned: string };
type Decode = (pcm: ArrayBuffer) => Promise<Result>;

function words(text: string) {
  return text.trim().split(/\s+/).filter(Boolean);
}

// Only splice continuous speech at a verified match. A cut can bisect a
// word, so allow a few unstable words on either side of the overlap.
function joinOverlap(previous: string, next: string): string | null {
  const left = words(previous);
  const right = words(next);
  const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  for (let n = Math.min(16, left.length, right.length); n >= 3; n--) {
    for (let skip = 0; skip <= Math.min(2, right.length - n); skip++) {
      for (let back = 0; back <= Math.min(2, left.length - n); back++) {
        const start = left.length - n - back;
        if (right.slice(skip, skip + n).every((w, j) => key(w) && key(w) === key(left[start + j]!))) {
          return [...left.slice(0, start), ...right.slice(skip)].join(" ");
        }
      }
    }
  }
  return null;
}

export class DictationStream {
  private samples = new Int16Array(RATE * 8);
  private length = 0;
  private start = 0;
  private lastSpeech = 0;
  private lastPreview = 0;
  private prefix = "";
  private overlap = false;
  private fullPassNeeded = false;
  private stopped = false;
  private pending = false;
  private failures = 0;
  private lastDecodedSpeech = -1;
  private settled: { end: number; text: string } | null = null;

  constructor(private decode: Decode, private publish: (text: string) => void) {}

  append(pcm: Int16Array, speech: boolean) {
    if (this.stopped) return false;
    const count = Math.min(MAX_DICTATION_SAMPLES - this.length, pcm.length);
    if (this.length + count > this.samples.length) {
      const larger = new Int16Array(Math.min(MAX_DICTATION_SAMPLES, Math.max(this.samples.length * 2, this.length + count)));
      larger.set(this.samples);
      this.samples = larger;
    }
    this.samples.set(pcm.subarray(0, count), this.length);
    this.length += count;
    if (speech) this.lastSpeech = this.length;
    this.preview();
    return this.length >= MAX_DICTATION_SAMPLES;
  }

  private preview() {
    if (this.stopped || this.pending) return;
    // The warm worker may still be loading, or prioritising a final pass.
    // Retry only the most recent window, with bounded backoff.
    const end = this.length;
    const pause = end - this.lastSpeech >= RATE * 0.32;
    if (end - this.lastPreview < STEP * (1 << Math.min(3, this.failures)) && (!pause || this.failures)) return;
    const segmentLength = end - this.start;
    // Never discard quiet samples based on an amplitude threshold. It is
    // only a hint to avoid re-decoding the same pause.
    if (this.lastSpeech <= this.start || (pause && this.lastDecodedSpeech === this.lastSpeech)) return;
    if (segmentLength > RATE * 30) {
      this.fullPassNeeded = true;
      this.start = end - RATE * 10;
      this.overlap = Boolean(this.prefix);
    }
    const commit = (pause && segmentLength >= RATE * 3) || segmentLength >= RATE * 12;
    this.lastPreview = end;
    this.pending = true;
    const lastSpeech = this.lastSpeech;
    const audio = this.samples.slice(this.start, end).buffer;
    void Promise.resolve().then(() => this.decode(audio)).then(({ cleaned }) => {
      this.failures = 0;
      if (pause) this.lastDecodedSpeech = lastSpeech;
      if (this.stopped || !cleaned) return;
      const joined = this.overlap ? joinOverlap(this.prefix, cleaned) : [this.prefix, cleaned].filter(Boolean).join(" ");
      if (joined) {
        this.publish(joined);
        if (pause) this.settled = { end, text: joined };
      }
      if (commit) {
        // Ambiguous joins can still show the latest words. Never use them
        // as the final transcript: retain the PCM for a single complete pass.
        if (!joined) this.fullPassNeeded = true;
        this.prefix = joined ?? cleaned;
        this.overlap = !pause;
        this.start = end - (pause ? 0 : OVERLAP);
      }
    }).catch(() => {
      this.failures++;
    }).finally(() => {
      this.pending = false;
      this.preview();
    });
  }

  stop() { this.stopped = true; }

  async finish(decode: Decode): Promise<Result> {
    this.stop();
    const all = () => decode(this.samples.slice(0, this.length).buffer);
    // If the last recognition included the end of speech and only digital
    // silence followed it, Done needs no additional inference. Any audible
    // tail, even below the meter threshold, still gets a final pass.
    if (!this.fullPassNeeded && this.settled && this.lastSpeech <= this.settled.end
        && !this.samples.subarray(this.settled.end, this.length).some((v) => v !== 0)) {
      return { raw: this.settled.text, cleaned: this.settled.text };
    }
    if (this.fullPassNeeded || !this.prefix) return all();
    if (this.length === this.start && !this.overlap) return { raw: this.prefix, cleaned: this.prefix };
    const tail = await decode(this.samples.slice(this.start, this.length).buffer);
    if (!tail.cleaned) {
      return this.overlap ? all() : { raw: this.prefix, cleaned: this.prefix };
    }
    const text = this.overlap ? joinOverlap(this.prefix, tail.cleaned) : this.prefix + " " + tail.cleaned;
    return text ? { raw: text, cleaned: text } : all();
  }
}
