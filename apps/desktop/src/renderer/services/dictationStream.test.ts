import { describe, expect, it } from "vitest";
import { DictationStream } from "./dictationStream";

const result = (text: string) => ({ raw: text, cleaned: text });
const second = 16_000;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("dictation audio ownership", () => {
  it("preserves the first and last frames through cold start, a busy preview and Done", async () => {
    const previews: string[] = [];
    const decoding = deferred();
    const cold = deferred();
    const busy = deferred();
    const stream = new DictationStream(async (buffer) => {
      if (buffer.byteLength === second * 2) {
        cold.resolve();
        throw new Error("worker loading");
      }
      decoding.resolve();
      await busy.promise;
      return result("late preview");
    }, (text) => previews.push(text));
    stream.append(new Int16Array(second).fill(101), true);
    await cold.promise;
    stream.append(new Int16Array(second).fill(202), true);
    await decoding.promise;
    stream.append(new Int16Array([3, 4, 5]), false);
    const final = await stream.finish(async (buffer) => {
      const samples = new Int16Array(buffer);
      expect(samples.length).toBe(second * 2 + 3);
      expect(samples[0]).toBe(101);
      expect(samples[second]).toBe(202);
      expect(samples.at(-1)).toBe(5);
      return result("complete sentence");
    });
    busy.resolve();
    await busy.promise;
    expect(final.cleaned).toBe("complete sentence");
    expect(previews).toEqual([]);
  });

  it("keeps both sides of a mid-word preview boundary in the final audio", async () => {
    const published = deferred();
    const stream = new DictationStream(async () => result("Start with the first branch"), () => published.resolve());
    stream.append(new Int16Array(13 * second).fill(123), true);
    await published.promise;
    stream.append(new Int16Array(second).fill(456), true);
    const final = await stream.finish(async (buffer) => {
      const samples = new Int16Array(buffer);
      expect(samples.length).toBe(14 * second);
      expect(samples[0]).toBe(123);
      expect(samples.at(-1)).toBe(456);
      return result("Start with the first branch and finish here");
    });
    expect(final.cleaned).toBe("Start with the first branch and finish here");
  });

  it("does not treat a quiet word after a settled preview as digital silence", async () => {
    const published = deferred();
    const stream = new DictationStream(async () => result("Open"), () => published.resolve());
    stream.append(new Int16Array(second / 4).fill(101), true);
    stream.append(new Int16Array(second), false);
    await published.promise;
    stream.append(new Int16Array([0, 1, 2, 1]), false);
    const final = await stream.finish(async (buffer) => {
      const samples = new Int16Array(buffer);
      expect(samples[0]).toBe(101);
      expect(samples.at(-1)).toBe(1);
      return result("Open it");
    });
    expect(final.cleaned).toBe("Open it");
  });
});
