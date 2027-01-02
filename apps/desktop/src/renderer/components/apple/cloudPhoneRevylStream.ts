import type { CloudPhoneDirectLink } from "../../../shared/cloudPhoneViewer";

/**
 * A DAEX Cloud iPhone's video, played by the desktop's own page: one WebRTC
 * connection (WHEP) into one muted `<video>`, with no page in between. It
 * follows DAEX's viewer page (`phoneViewerPage.ts`): the same ICE wait, the
 * same SDP exchange and the same "the phone ended" answers. Unlike that page
 * it connects again when the network drops it.
 *
 * The element outlives every connection, so a reconnect keeps the last picture
 * up until the next one draws. Links are credentials: no error or log here
 * carries one.
 */

export type RevylStreamState = "connecting" | "live" | "ended" | "error";

export type RevylStreamLink = Pick<CloudPhoneDirectLink, "whep" | "iceServers">;

type StreamDeps = {
  createPeer: (config: RTCConfiguration) => RTCPeerConnection;
  createStream: (track: MediaStreamTrack) => MediaStream;
  fetch: typeof fetch;
};

export type RevylStreamOptions = {
  video: HTMLVideoElement;
  link: RevylStreamLink;
  onState: (state: RevylStreamState) => void;
  /** The stream refused this link: a fresh one is needed. Reconnects go on meanwhile. */
  onLinkRefused?: () => void;
  /**
   * This page could never reach the stream's server at all (a policy or CORS
   * refusal, not a slow phone): the caller shows the phone another way.
   */
  onUnreachable?: () => void;
  deps?: Partial<StreamDeps>;
};

export type RevylStream = {
  /**
   * A newer link for the same phone. A working picture stays; the next
   * connection uses it. After "ended" it starts again: only the old link had.
   */
  updateLink: (link: RevylStreamLink) => void;
  /** After "ended": try again on the current link, which may be the same one renewed. */
  restart: () => void;
  /** The phone said it ended, on its input socket. */
  end: () => void;
  /** Off screen for a while: drop the connection, keep the last picture. */
  setSuspended: (suspended: boolean) => void;
  close: () => void;
};

/** The viewer page's ICE wait: this long at most, or this long after the first STUN/TURN candidate. */
const ICE_MAX_WAIT_MS = 2_000;
const ICE_RELAY_GRACE_MS = 250;
const REQUEST_TIMEOUT_MS = 12_000;
/** From the answer to the first picture. */
const FIRST_FRAME_TIMEOUT_MS = 12_000;
/** A "disconnected" peer often comes back by itself within this. */
const DISCONNECT_GRACE_MS = 3_000;
const RETRY_MIN_MS = 500;
const RETRY_MAX_MS = 8_000;
/** Failures in a row before the pane says so. The retries go on. */
const FAILURES_BEFORE_ERROR = 5;
const REFUSED_FETCHES_BEFORE_UNREACHABLE = 3;

type Connection = {
  pc: RTCPeerConnection;
  abort: AbortController;
  timers: Set<ReturnType<typeof setTimeout>>;
  /** Its first picture is up. */
  drew: boolean;
};

class StreamFailure extends Error {
  constructor(readonly kind: "ended" | "refused" | "blocked" | "failed") {
    super(kind);
  }
}

/** Resolves once enough ICE candidates are in: all of them, the grace after a relayed one, or the longest wait. */
function iceGathered(pc: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (pc.iceGatheringState === "complete" || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let grace: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      clearTimeout(longest);
      if (grace) clearTimeout(grace);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCandidate);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate) finish();
      // Only a non-host candidate starts the grace, so a strict firewall's
      // slower STUN/TURN answer is never cut off.
      else if (!grace && !/\btyp host\b/.test(event.candidate.candidate || "")) grace = setTimeout(finish, ICE_RELAY_GRACE_MS);
    };
    const longest = setTimeout(finish, ICE_MAX_WAIT_MS);
    pc.addEventListener("icegatheringstatechange", onState);
    pc.addEventListener("icecandidate", onCandidate);
    signal.addEventListener("abort", finish);
  });
}

export function openRevylStream(options: RevylStreamOptions): RevylStream {
  const { video, onState } = options;
  const deps: StreamDeps = {
    createPeer: (config) => new RTCPeerConnection(config),
    createStream: (track) => new MediaStream([track]),
    fetch: (...args) => globalThis.fetch(...args),
    ...options.deps,
  };
  let link = options.link;
  let state: RevylStreamState | null = null;
  let closed = false;
  let suspended = false;
  let failures = 0;
  let blockedFetches = 0;
  let everConnected = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The connection in use. Every callback checks it is still its own. */
  let current: Connection | null = null;

  const say = (next: RevylStreamState) => {
    if (state === next || closed) return;
    state = next;
    onState(next);
  };

  const dropConnection = () => {
    const connection = current;
    current = null;
    if (!connection) return;
    connection.abort.abort();
    for (const timer of connection.timers) clearTimeout(timer);
    const { pc } = connection;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    for (const receiver of pc.getReceivers()) receiver.track?.stop();
    pc.close();
  };

  const clearRetry = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const end = () => {
    clearRetry();
    dropConnection();
    say("ended");
  };

  const failed = (kind: StreamFailure["kind"]) => {
    if (closed || state === "ended") return;
    dropConnection();
    if (kind === "ended") {
      end();
      return;
    }
    if (kind === "refused") options.onLinkRefused?.();
    if (kind === "blocked" && !everConnected && globalThis.navigator?.onLine !== false) {
      blockedFetches += 1;
      if (blockedFetches >= REFUSED_FETCHES_BEFORE_UNREACHABLE) {
        clearRetry();
        options.onUnreachable?.();
        return;
      }
    }
    failures += 1;
    // The last picture stays up while a dropped connection comes back.
    if (failures >= FAILURES_BEFORE_ERROR) say("error");
    else if (state !== "live" && state !== "error") say("connecting");
    if (suspended) return;
    clearRetry();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(failures - 1, 10)));
  };

  const connect = async () => {
    if (closed || suspended || current || state === "ended") return;
    if (state === null) say("connecting");
    let pc: RTCPeerConnection;
    try {
      pc = deps.createPeer({ iceServers: link.iceServers, bundlePolicy: "max-bundle" });
    } catch {
      failed("failed");
      return;
    }
    const connection: Connection = { pc, abort: new AbortController(), timers: new Set(), drew: false };
    current = connection;
    const mine = () => !closed && current === connection;
    const after = (delayMs: number, run: () => void) => {
      const timer = setTimeout(() => {
        connection.timers.delete(timer);
        if (mine()) run();
      }, delayMs);
      connection.timers.add(timer);
      return timer;
    };

    pc.addTransceiver("video", { direction: "recvonly" });
    pc.ontrack = (event) => {
      if (!mine() || event.track.kind !== "video") return;
      // Touches need the newest picture, not a smooth late one.
      if (event.receiver && "jitterBufferTarget" in event.receiver) event.receiver.jitterBufferTarget = 0;
      // Not `requestVideoFrameCallback`: a hidden window never calls it.
      video.addEventListener("loadeddata", () => {
        if (!mine()) return;
        connection.drew = true;
        everConnected = true;
        failures = 0;
        say("live");
      }, { once: true, signal: connection.abort.signal });
      video.srcObject = deps.createStream(event.track);
      void video.play().catch(() => {
        // Muted video plays by itself; the first picture is what counts.
      });
    };
    let grace: ReturnType<typeof setTimeout> | null = null;
    pc.onconnectionstatechange = () => {
      if (!mine()) return;
      if (grace) {
        clearTimeout(grace);
        connection.timers.delete(grace);
        grace = null;
      }
      if (pc.connectionState === "failed" || pc.connectionState === "closed") failed("failed");
      else if (pc.connectionState === "disconnected") grace = after(DISCONNECT_GRACE_MS, () => failed("failed"));
    };

    try {
      await pc.setLocalDescription(await pc.createOffer());
      await iceGathered(pc, connection.abort.signal);
      if (!mine()) return;
      const requestTimer = after(REQUEST_TIMEOUT_MS, () => failed("failed"));
      const answer = await deps.fetch(link.whep, {
        method: "POST",
        headers: { "content-type": "application/sdp" },
        body: pc.localDescription?.sdp ?? "",
        signal: connection.abort.signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      }).catch(() => {
        throw new StreamFailure("blocked");
      });
      if (!mine()) return;
      if (answer.status === 404 || answer.status === 410) throw new StreamFailure("ended");
      if (answer.status === 401 || answer.status === 403) throw new StreamFailure("refused");
      if (!answer.ok) throw new StreamFailure("failed");
      const sdp = await answer.text();
      if (!mine()) return;
      clearTimeout(requestTimer);
      connection.timers.delete(requestTimer);
      await pc.setRemoteDescription({ type: "answer", sdp });
      after(FIRST_FRAME_TIMEOUT_MS, () => {
        if (!connection.drew) failed("failed");
      });
    } catch (error) {
      if (mine()) failed(error instanceof StreamFailure ? error.kind : "failed");
    }
  };

  const restart = () => {
    if (closed || state !== "ended") return;
    state = null;
    failures = 0;
    void connect();
  };

  void connect();

  return {
    updateLink(next) {
      const renewed = next.whep !== link.whep;
      link = next;
      if (closed) return;
      if (state === "ended") {
        if (renewed) restart();
        return;
      }
      if (suspended) return;
      // A connection that waits to retry, tries the new link now.
      if (!current) {
        clearRetry();
        void connect();
      }
    },
    restart,
    end() {
      if (!closed) end();
    },
    setSuspended(next) {
      if (closed || suspended === next) return;
      suspended = next;
      if (state === "ended") return;
      if (next) {
        clearRetry();
        dropConnection();
      } else {
        failures = 0;
        void connect();
      }
    },
    close() {
      if (closed) return;
      closed = true;
      clearRetry();
      dropConnection();
      video.pause();
      video.srcObject = null;
    },
  };
}
