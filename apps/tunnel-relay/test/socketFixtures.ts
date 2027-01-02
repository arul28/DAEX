import type { RELAY_READY_VERSION } from "../src/tunnelDo";

// Minimal Durable Object storage stand-in — enough to exercise the claim path
// and the pre-upgrade auth rejections without a live runtime. Socket pairing
// and hibernation are covered by the wrangler-dev smoke test (see README).
export class FakeStorage {
  private map = new Map<string, unknown>();
  private alarm: number | null = null;
  getAlarmCalls = 0;
  setAlarmCalls = 0;
  async get<T>(key: string | string[]): Promise<T | Map<string, T> | undefined> {
    if (Array.isArray(key)) {
      const result = new Map<string, T>();
      for (const item of key) {
        if (this.map.has(item)) result.set(item, this.map.get(item) as T);
      }
      return result;
    }
    return this.map.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }
  async getAlarm(): Promise<number | null> {
    this.getAlarmCalls += 1;
    return this.alarm;
  }
  async setAlarm(time: number): Promise<void> {
    this.setAlarmCalls += 1;
    this.alarm = time;
  }
}

export type TestSocketRole = "control" | "client" | "pipe";

export class FakeSocket {
  readyState = 1;
  readonly sent: unknown[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  throwOnSend = false;

  constructor(
    readonly tags: string[],
    private attachment: {
      role: TestSocketRole;
      id?: string;
      epoch?: string;
      readyVersion?: typeof RELAY_READY_VERSION;
      established?: boolean;
      legacyBuffered?: true;
      legacyStateUnknown?: true;
      correlationId?: string;
      waitingHostUntil?: number;
      pipeKind?: string;
      pipePath?: string;
      guestGrantId?: string;
      clientIp?: string;
      ts: number;
    },
  ) {}

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  serializeAttachment(attachment: unknown): void {
    this.attachment = attachment as typeof this.attachment;
  }

  send(value: unknown): void {
    if (this.throwOnSend) throw new Error("socket is dead");
    this.sent.push(value);
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    this.readyState = 3;
  }
}
