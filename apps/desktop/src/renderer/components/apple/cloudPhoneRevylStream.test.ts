import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openRevylStream, type RevylStreamState } from "./cloudPhoneRevylStream";

class FakePeer extends EventTarget {
  iceGatheringState = "complete";
  connectionState = "new";
  localDescription = { sdp: "offer" };
  ontrack: ((event: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  track = { kind: "video", stop: vi.fn() };
  closed = false;
  addTransceiver = vi.fn();
  createOffer = async () => ({});
  setLocalDescription = async () => {};
  setRemoteDescription = async () => { this.ontrack?.({ track: this.track, receiver: {} }); };
  getReceivers = () => [{ track: this.track }];
  close() { this.closed = true; }
  go(state: string) { this.connectionState = state; this.onconnectionstatechange?.(); }
}

class FakeVideo extends EventTarget {
  srcObject: unknown = null;
  play = async () => {};
  pause = vi.fn();
}

function setup(answer: (url: string) => Partial<Response> | Error, gathering = "complete") {
  const peers: FakePeer[] = [];
  const asked: string[] = [];
  const states: RevylStreamState[] = [];
  const video = new FakeVideo();
  const on = { onLinkRefused: vi.fn(), onUnreachable: vi.fn() };
  const stream = openRevylStream({
    video: video as unknown as HTMLVideoElement,
    link: { whep: "https://x.revyl.ai/1", iceServers: [] },
    onState: (state) => states.push(state),
    ...on,
    deps: {
      createPeer: () => {
        const peer = new FakePeer();
        peer.iceGatheringState = gathering;
        peers.push(peer);
        return peer as unknown as RTCPeerConnection;
      },
      createStream: (track) => ({ track }) as unknown as MediaStream,
      fetch: (async (url: string) => {
        asked.push(url);
        const result = answer(url);
        if (result instanceof Error) throw result;
        return { ok: true, status: 201, text: async () => "answer", ...result };
      }) as unknown as typeof fetch,
    },
  });
  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const draw = async () => {
    await settle();
    video.dispatchEvent(new Event("loadeddata"));
  };
  return { stream, peers, asked, states, video, on, settle, draw };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a phone's video played by the desktop", () => {
  it("is live at its first picture, not at the answer", async () => {
    const { states, draw, settle } = setup(() => ({}));
    await settle();
    expect(states).toEqual(["connecting"]);
    await draw();
    expect(states).toEqual(["connecting", "live"]);
  });

  it("waits a moment for relayed addresses, and at most two seconds", async () => {
    const relayed = setup(() => ({}), "gathering");
    await relayed.settle(100);
    const candidate = (typ: string) => Object.assign(new Event("icecandidate"), { candidate: { candidate: `candidate:1 1 udp 1 1.2.3.4 5 typ ${typ}` } });
    relayed.peers[0]!.dispatchEvent(candidate("host"));
    await relayed.settle(300);
    expect(relayed.asked).toHaveLength(0);
    relayed.peers[0]!.dispatchEvent(candidate("relay"));
    await relayed.settle(250);
    expect(relayed.asked).toHaveLength(1);
    const quiet = setup(() => ({}), "gathering");
    await quiet.settle(1_990);
    expect(quiet.asked).toHaveLength(0);
    await quiet.settle(10);
    expect(quiet.asked).toHaveLength(1);
  });

  it("reconnects a dropped picture without ever leaving live, and closes the old connection", async () => {
    const { peers, states, draw, settle } = setup(() => ({}));
    await draw();
    peers[0]!.go("failed");
    expect(peers[0]!.closed).toBe(true);
    expect(peers[0]!.track.stop).toHaveBeenCalled();
    await settle(500);
    expect(peers).toHaveLength(2);
    await draw();
    expect(states).toEqual(["connecting", "live"]);
  });

  it("lets a short disconnect heal by itself", async () => {
    const { peers, draw, settle } = setup(() => ({}));
    await draw();
    peers[0]!.go("disconnected");
    await settle(2_000);
    peers[0]!.go("connected");
    await settle(10_000);
    expect(peers).toHaveLength(1);
  });

  it("keeps a healthy connection through a new link, and uses it for the next one", async () => {
    const { stream, peers, asked, draw, settle } = setup(() => ({}));
    await draw();
    stream.updateLink({ whep: "https://x.revyl.ai/2", iceServers: [] });
    await settle(1_000);
    expect(peers).toHaveLength(1);
    peers[0]!.go("failed");
    await settle(500);
    expect(asked).toEqual(["https://x.revyl.ai/1", "https://x.revyl.ai/2"]);
  });

  it.each([404, 410])("ends on %s and stays ended until it is asked again or a new link comes", async (status) => {
    const { stream, states, asked, settle } = setup((url) => url.endsWith("/1") ? { ok: false, status } : {});
    await settle(60_000);
    expect(states).toEqual(["connecting", "ended"]);
    expect(asked).toHaveLength(1);
    stream.restart();
    await settle();
    expect(asked).toEqual(["https://x.revyl.ai/1", "https://x.revyl.ai/1"]);
    stream.updateLink({ whep: "https://x.revyl.ai/2", iceServers: [] });
    await settle();
    expect(asked).toHaveLength(3);
  });

  it("asks for a new link when this one is refused", async () => {
    const { on, settle } = setup(() => ({ ok: false, status: 403 }));
    await settle();
    expect(on.onLinkRefused).toHaveBeenCalledTimes(1);
  });

  it("gives the phone to its page when this window may not reach the server at all", async () => {
    const { on, asked, states, settle } = setup(() => new TypeError("Failed to fetch"));
    await settle(60_000);
    expect(on.onUnreachable).toHaveBeenCalledTimes(1);
    expect(asked).toHaveLength(3);
    expect(states).toEqual(["connecting"]);
  });

  it("opens nothing while suspended or after close, and leaves nothing running", async () => {
    const { stream, peers, video, draw, settle } = setup(() => ({}));
    await draw();
    stream.setSuspended(true);
    expect(peers[0]!.closed).toBe(true);
    await settle(30_000);
    expect(peers).toHaveLength(1);
    stream.setSuspended(false);
    await settle();
    expect(peers).toHaveLength(2);
    stream.close();
    stream.updateLink({ whep: "https://x.revyl.ai/3", iceServers: [] });
    await settle(30_000);
    expect(peers).toHaveLength(2);
    expect(peers[1]!.closed).toBe(true);
    expect(video.srcObject).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
