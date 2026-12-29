import { createHmac } from "node:crypto";
import { vi } from "vitest";
import { handleNomacWebhook } from "../src/cloud/phones";
import type { CloudWaitUntil } from "../src/cloud/analytics";
import type { CloudEnv } from "../src/cloud/store";

type Row = Record<string, unknown>;
const MINUTE = 60_000;

/** One ready Mac, the NoMac calls made against it, and signed deliveries on the test clock. */
export function stubCloudMac(env: CloudEnv, instanceId: string, now: () => number) {
  Object.assign(env, { NOMAC_API_KEY: "nmk_test", MAC_COMPUTERS: "all" });
  const session: Row = {
    id: "ses_mac", state: "ready", label: `adem:${instanceId}`,
    ready_at: new Date(now() - MINUTE).toISOString(), created_at: new Date(now() - 2 * MINUTE).toISOString(), shutdown_at: null,
  };
  const provider = {
    session,
    calls: [] as string[],
    reads: 0,
    bootKeys: [] as string[],
    extensions: [] as unknown[],
    extendStatus: 200,
    loseExtendResponse: false,
    /** What each start asked, and NoMac's answers to `GET /usage/labels`, a page each. */
    starts: [] as Row[],
    usagePages: [] as Row[][],
    /** Unset: a delivery's work after its answer is dropped, as when its Worker is cut. */
    waitUntil: undefined as CloudWaitUntil | undefined,
    deliver(type: string, data: Row = {}, delivered: Row = {}) {
      return provider.deliverRaw(type, { ...data, session: { ...session, ...delivered } });
    },
    /** A delivery with exactly this `data`; `id` tells two of one type apart. */
    deliverRaw(type: string, data: Row, id = `evt_${type}`) {
      env.NOMAC_WEBHOOK_SECRET = "whsec_test";
      const raw = JSON.stringify({ id, type, data });
      const t = Math.floor(now() / 1000);
      const v1 = createHmac("sha256", env.NOMAC_WEBHOOK_SECRET).update(`${t}.${raw}`).digest("hex");
      return handleNomacWebhook(new Request("https://directory.test/cloud/nomac/webhook", {
        method: "POST", headers: { "nomac-signature": `t=${t},v1=${v1}` }, body: raw,
      }), env, now(), provider.waitUntil);
    },
  };
  const network = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://nomac.app/")) return network(input, init);
    const call = `${init?.method ?? "GET"} ${url.replace("https://nomac.app/api/v1", "")}`;
    provider.calls.push(call);
    if (call === "GET /mac/sessions/ses_mac") {
      provider.reads += 1;
      return Response.json({ session });
    }
    if (call === "POST /mac/sessions/ses_mac/extend") {
      const body = JSON.parse(String(init?.body));
      provider.extensions.push(body);
      const status = provider.extendStatus;
      if (status !== 200) {
        const code = status === 409 ? "session_not_running" : status === 400 ? "invalid_request" : "unavailable";
        return Response.json({ error: { code } }, { status });
      }
      const deadline = (session.activity as { hard_deadline_at: number }).hard_deadline_at;
      session.activity = { hard_deadline_at: deadline + body.minutes * MINUTE };
      if (provider.loseExtendResponse) throw new TypeError("Response lost after extension");
      return Response.json({ session });
    }
    const key = new Headers(init?.headers).get("idempotency-key") ?? "";
    if (call.startsWith("POST /mac/sessions/ses_mac/jobs?") && key.startsWith("ade-mac-boot-")) {
      provider.bootKeys.push(key);
      return Response.json({ job: { id: "job_boot", state: "exited", exit_code: 0 } });
    }
    if (call === "POST /mac/sessions") {
      provider.starts.push(JSON.parse(String(init?.body)));
      Object.assign(session, { state: "starting", ready_at: null, shutdown_at: null });
      return Response.json({ session }, { status: 201 });
    }
    if (call.startsWith("GET /usage/labels?")) {
      const offset = Number(new URL(url).searchParams.get("offset"));
      return Response.json({ labels: provider.usagePages[offset] ?? [], next_offset: offset + 1 < provider.usagePages.length ? offset + 1 : null });
    }
    if (call.startsWith("GET /mac/sessions?")) return Response.json({ sessions: [session] });
    if (call === "DELETE /mac/sessions/ses_mac?confirm=true") {
      Object.assign(session, { state: "ended", shutdown_at: new Date(now()).toISOString() });
      return Response.json({ session });
    }
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  });
  return provider;
}
