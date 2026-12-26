import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeVideoRecord, VIDEO_RECORD_TYPE_CONFIG } from "../../../shared/types/videoRecords";
import {
  createH264StreamPlayer,
  DECODE_FAILURE_LIMIT,
  type H264RecordHandlers,
  type H264StreamStatus,
} from "./h264StreamPlayer";

type FakeDecodedFrame = {
  displayWidth: number;
  displayHeight: number;
  timestamp: number;
  close: ReturnType<typeof vi.fn>;
};

type FakeDecoder = {
  state: string;
  decodeQueueSize: number;
  configure: ReturnType<typeof vi.fn>;
  decode: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  triggerError: (error: Error) => void;
  emitFrame: (timestamp?: number) => FakeDecodedFrame;
};

type FakeSocket = {
  readyState: number;
  binaryType: string;
  sent: string[];
  closed: boolean;
  onopen: (() => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send: (data: string) => void;
  close: () => void;
};

function makeConfigPacket(codec = "avc1.42e01e"): ArrayBuffer {
  const payload = new TextEncoder().encode(JSON.stringify({ codec, annexB: true, width: 390, height: 844 }));
  const record = encodeVideoRecord(VIDEO_RECORD_TYPE_CONFIG, payload);
  const out = new Uint8Array(record.byteLength);
  out.set(record);
  return out.buffer;
}

describe("createH264StreamPlayer decode-error lifecycle contracts", () => {
  const originalDecoder = (globalThis as Record<string, unknown>).VideoDecoder;
  const originalChunk = (globalThis as Record<string, unknown>).EncodedVideoChunk;
  const originalWebSocket = (globalThis as Record<string, unknown>).WebSocket;

  const installMockWebCodecs = (): FakeDecoder[] => {
    const decoders: FakeDecoder[] = [];
    class MockVideoDecoder {
      state = "unconfigured";
      decodeQueueSize = 0;
      configure = vi.fn(() => {
        this.state = "configured";
      });
      decode = vi.fn();
      close = vi.fn(() => {
        this.state = "closed";
      });
      triggerError: (error: Error) => void;
      emitFrame: (timestamp?: number) => FakeDecodedFrame;
      constructor(init: { output: (frame: FakeDecodedFrame) => void; error: (error: Error) => void }) {
        this.triggerError = init.error;
        this.emitFrame = (timestamp = 33_333) => {
          const frame: FakeDecodedFrame = { displayWidth: 390, displayHeight: 844, timestamp, close: vi.fn() };
          init.output(frame);
          return frame;
        };
        decoders.push(this);
      }
    }
    class MockEncodedVideoChunk {
      constructor(public readonly init: unknown) {}
    }
    (globalThis as Record<string, unknown>).VideoDecoder = MockVideoDecoder;
    (globalThis as Record<string, unknown>).EncodedVideoChunk = MockEncodedVideoChunk;
    return decoders;
  };

  const makeCanvas = (): HTMLCanvasElement =>
    ({ width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }) }) as unknown as HTMLCanvasElement;

  afterEach(() => {
    if (originalDecoder === undefined) delete (globalThis as Record<string, unknown>).VideoDecoder;
    else (globalThis as Record<string, unknown>).VideoDecoder = originalDecoder;
    if (originalChunk === undefined) delete (globalThis as Record<string, unknown>).EncodedVideoChunk;
    else (globalThis as Record<string, unknown>).EncodedVideoChunk = originalChunk;
    if (originalWebSocket === undefined) delete (globalThis as Record<string, unknown>).WebSocket;
    else (globalThis as Record<string, unknown>).WebSocket = originalWebSocket;
  });

  it("closes VideoDecoder, unsubscribes push source, blocks decoder resurrection, and preserves terminal error status", () => {
    const decoders = installMockWebCodecs();
    let handlers!: H264RecordHandlers;
    const unsubscribe = vi.fn();
    const statuses: Array<{ status: H264StreamStatus; message: string | null }> = [];

    const player = createH264StreamPlayer({
      source: {
        kind: "push",
        subscribe: (next) => {
          handlers = next;
          return unsubscribe;
        },
      },
      canvas: makeCanvas(),
      streamGoneCode: "STREAM_GONE",
      onStatus: (status, message) => statuses.push({ status, message }),
    });

    const configRecord = { kind: "config" as const, codec: "avc1.42e01e", annexB: true, width: 390, height: 844 };
    handlers.onRecord(configRecord);
    expect(decoders).toHaveLength(1);

    for (let i = 0; i < DECODE_FAILURE_LIMIT; i += 1) {
      decoders[decoders.length - 1]!.triggerError(new Error(`decode boom ${i + 1}`));
    }

    expect(decoders[decoders.length - 1]!.close).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(statuses[statuses.length - 1]).toEqual({
      status: "error",
      message: `STREAM_GONE: decode boom ${DECODE_FAILURE_LIMIT}`,
    });

    const decoderCountAtTerminal = decoders.length;
    handlers.onRecord(configRecord);
    handlers.onEnd();
    expect(decoders).toHaveLength(decoderCountAtTerminal);
    expect(statuses[statuses.length - 1]?.status).toBe("error");

    player.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("closes the WebSocket with a hidden notice on terminal decode failure so host encoding does not stay pinned", async () => {
    const decoders = installMockWebCodecs();
    const sockets: FakeSocket[] = [];
    class MockWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = MockWebSocket.OPEN;
      binaryType = "blob";
      sent: string[] = [];
      closed = false;
      onopen: (() => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      constructor() {
        sockets.push(this);
      }
      send(data: string): void {
        this.sent.push(data);
      }
      close(): void {
        if (this.closed) return;
        this.closed = true;
        this.readyState = MockWebSocket.CLOSED;
        this.onclose?.({ code: 1000, reason: "" } as CloseEvent);
      }
    }
    (globalThis as Record<string, unknown>).WebSocket = MockWebSocket;

    const statuses: Array<{ status: H264StreamStatus; message: string | null }> = [];
    const player = createH264StreamPlayer({
      source: { kind: "socket", url: "wss://relay.example/apple/stream/ticket" },
      canvas: makeCanvas(),
      streamGoneCode: "STREAM_GONE",
      onStatus: (status, message) => statuses.push({ status, message }),
    });

    const deliverConfig = async (socket: FakeSocket): Promise<void> => {
      socket.onopen?.();
      socket.onmessage?.({ data: makeConfigPacket() } as MessageEvent);
      await vi.waitFor(() => expect(decoders.length).toBeGreaterThanOrEqual(sockets.length));
    };

    for (let i = 0; i < DECODE_FAILURE_LIMIT; i += 1) {
      await deliverConfig(sockets[sockets.length - 1]!);
      decoders[decoders.length - 1]!.triggerError(new Error(`socket decode fail ${i + 1}`));
    }

    const lastSocket = sockets[sockets.length - 1]!;
    await vi.waitFor(() => {
      expect(lastSocket.closed).toBe(true);
      expect(lastSocket.sent).toContain(JSON.stringify({ t: "hidden" }));
    });
    expect(statuses[statuses.length - 1]).toEqual({
      status: "error",
      message: `STREAM_GONE: socket decode fail ${DECODE_FAILURE_LIMIT}`,
    });

    player.stop();
  });

  it("recovers from transient decode failures below the limit and resets the failure count after drawing a frame", () => {
    const decoders = installMockWebCodecs();
    let handlers!: H264RecordHandlers;
    const unsubscribe = vi.fn();
    const statuses: Array<{ status: H264StreamStatus; message: string | null }> = [];

    const player = createH264StreamPlayer({
      source: {
        kind: "push",
        subscribe: (next) => {
          handlers = next;
          return unsubscribe;
        },
      },
      canvas: makeCanvas(),
      onStatus: (status, message) => statuses.push({ status, message }),
    });

    handlers.onRecord({ kind: "config", codec: "avc1.42e01e", annexB: true, width: 390, height: 844 });
    // Two consecutive errors stay below DECODE_FAILURE_LIMIT (3) and rebuild the decoder.
    decoders[0]!.triggerError(new Error("transient 1"));
    decoders[1]!.triggerError(new Error("transient 2"));
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(statuses[statuses.length - 1]?.status).toBe("connecting");

    // Drawing a good frame returns to "playing" and clears the failure window.
    const drawn = decoders[2]!.emitFrame();
    expect(drawn.close).toHaveBeenCalledTimes(1);
    expect(statuses[statuses.length - 1]?.status).toBe("playing");

    // A later single error does not inherit the earlier two and stays recoverable.
    decoders[2]!.triggerError(new Error("later transient"));
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(statuses[statuses.length - 1]?.status).toBe("connecting");

    player.stop();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
