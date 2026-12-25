import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleLaunchJoin } from "../src/cloud/launches";
import { readSignInAnswer } from "../src/cloud/computerCommands";
import { signInComputer } from "../src/cloud/computerSignIn";
import { withBotLinks, type CloudEnv, type ComputerRow } from "../src/cloud/store";
import { handleDeviceAppApprovalRequest } from "../src/deviceAppApproval";
import { handleDeviceAuthorizationRequest, type DeviceAuthorizationEnv } from "../src/deviceAuthorization";
import { deviceConfirmationRequest, signInUrlFrom } from "./helpers";
import { mintToken } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

/**
 * The approval page of a cloud computer's sign-in checks that the account owns
 * the computer. Runs the real join, page, callback and token routes on the
 * migrations' own SQL; only Clerk and the provider are stood in for.
 */

const SECRET = "computer-device-secret-with-at-least-32-bytes";
const MINUTE = 60_000;
let env: CloudEnv & DeviceAuthorizationEnv;
let now: number;
let handed: { launchId: string; join: string; signInOf?: string };
let brain: Record<string, unknown>;
let revoked: string[];

const provider = {
  getInstance: async () => ({ status: "running" }),
  exec: async (_id: string, command: string) => {
    const file = /printf %s '([^']+)'/.exec(command);
    if (!file) return { stdout: JSON.stringify(brain) };
    handed = JSON.parse(Buffer.from(file[1]!, "base64").toString("utf8"));
    return { stdout: "handed" };
  },
};
const askSignIn = async () => {
  const row = await env.DB.prepare("select * from cloud_computers").first<ComputerRow>();
  return await signInComputer(env, provider as never, (await withBotLinks(env, [row!]))[0]!, now);
};
const device = async (path: string, init: RequestInit, sub?: string) => (await handleDeviceAuthorizationRequest(new Request(`https://directory.test${path}`, init), env, {
  now: () => now,
  fetchImpl: (async () => new Response(JSON.stringify({
    access_token: await mintToken({ sub: sub! }), refresh_token: `refresh-${sub}`, id_token: "id", expires_in: 3600,
  }))) as typeof fetch,
  extractSessionId: async () => ({ userId: sub!, sessionId: `session-${sub}` }),
  revokeEarlySessionGrant: async ({ refreshToken }) => Boolean(revoked.push(refreshToken)),
}))!;
const post = (path: string, body: unknown) => device(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const newCode = async () => await (await post("/device/code", { device_secret: SECRET })).json() as { device_code: string; user_code: string };
const collect = async (code: { device_code: string }) => {
  now += 20_000;
  return await (await post("/device/token", { device_code: code.device_code, device_secret: SECRET })).json() as { access_token?: string; error?: string };
};
/** A person confirms the page in a browser that is signed in as `sub`. */
const approve = async (code: { user_code: string }, sub: string, { beforeCallback, fields }: { beforeCallback?: () => void; fields?: Record<string, string> } = {}) => {
  const confirm = deviceConfirmationRequest(code.user_code, {}, fields);
  const page = await handleDeviceAuthorizationRequest(confirm, env, { now: () => now });
  const signIn = (await signInUrlFrom(page!)).searchParams;
  beforeCallback?.();
  const answer = await device(`/device/callback?code=c&state=${signIn.get("state")}`, {}, sub);
  return { status: answer.status, text: await answer.text(), prompt: signIn.get("prompt") };
};
/** The same code in the app of `sub`, which reads it first and then approves it. */
const inApp = async (code: { user_code: string }, method: "GET" | "POST", sub: string) => {
  const url = `https://directory.test/device/approve${method === "GET" ? `?user_code=${code.user_code}` : ""}`;
  const answer = (await handleDeviceAppApprovalRequest(new Request(url, method === "GET" ? {} : {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify({ user_code: code.user_code }),
  }), env, { now: () => now, authenticateCaller: async () => ({ ok: true, userId: sub }) as never }))!;
  return { status: answer.status, body: await answer.json() as Record<string, unknown> };
};
const join = async (body: Record<string, unknown>) => {
  const path = `/cloud/launches/${handed.launchId}/join`;
  return await handleLaunchJoin(new Request(`https://directory.test${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-ade-instance": "abcde12345" }, body: JSON.stringify({ nonce: handed.join, ...body }),
  }), env, path, { provider: provider as never, now });
};
/** The computer's own link did not work, so it asks for a person's approval of a fresh code. */
const waitForApproval = async () => {
  expect(await askSignIn()).toEqual({ state: "signing_in" });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ url: "https://clerk.test/ticket" })));
  expect((await join({ userCode: (await newCode()).user_code })).status).toBe(200);
  const code = await newCode();
  expect((await join({ needsApproval: true, userCode: code.user_code })).status).toBe(200);
  return code;
};

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  now = Date.now();
  revoked = [];
  brain = { signedIn: false, userId: null, sessionState: "signed_out" };
  env = { DB: sqliteD1().DB, CLERK_ISSUER: "https://clerk.test", CLERK_OAUTH_CLIENT_ID: "client", CLERK_SECRET_KEY: "secret" } as never;
  await env.DB.prepare(`
    insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at, template_version, channel)
    values ('abcde12345', 'user_1', 'default', 2, 4, 4, 1000, 'running', ?1, ?1, 'ade@60', 'beta')
  `).bind(now).run();
});

describe("the approval page of a cloud computer's sign-in", () => {
  it("takes only the account that owns the computer, and the same page then takes another account", async () => {
    const code = await waitForApproval();
    // The app of another account learns nothing of it and gets no link.
    for (const method of ["GET", "POST"] as const) {
      const refused = await inApp(code, method, "user_2");
      expect(refused).toMatchObject({ status: 403, body: { error: "other_account" } });
      expect(refused.body).not.toHaveProperty("machine_name");
    }
    expect(await inApp(code, "GET", "user_1")).toMatchObject({ status: 200, body: { status: "pending" } });
    const other = await approve(code, "user_2");
    expect(other.status).toBe(403);
    expect(other.prompt).toBeNull();
    expect(other.text).not.toMatch(/user_[12]/);
    expect(revoked).toEqual(["refresh-user_2"]);
    expect((await collect(code)).error).toBe("authorization_pending");
    expect(await askSignIn()).toMatchObject({ state: "needs_approval" });

    // The page's own button: what it sends is what the sign-in must be asked with.
    const fields = Object.fromEntries([...other.text.matchAll(/type="hidden" name="([^"]+)" value="([^"]+)"/g)].map((field) => [field[1]!, field[2]!]));
    expect(await approve(code, "user_1", { fields })).toMatchObject({ status: 200, prompt: "login" });
    expect((await collect(code)).access_token).toBeTruthy();
    expect(handed.signInOf).toBe("user_1");
  });

  it("approves nothing while the owner can't be read, and a later try works", async () => {
    const code = await waitForApproval();
    const { DB } = env;
    const failed = await approve(code, "user_1", { beforeCallback: () => {
      env.DB = { prepare: (sql: string) => { if (sql.includes("cloud_computer_sign_ins")) throw new Error("D1_ERROR"); return DB.prepare(sql); } } as never;
    } });
    env.DB = DB;
    expect(failed.status).toBe(503);
    expect((await collect(code)).error).toBe("authorization_pending");
    expect((await approve(code, "user_1")).status).toBe(200);
  });

  it("asks again when the computer collects its sign-in", async () => {
    await waitForApproval();
    const late = await newCode();
    // The join names its code after the approval here.
    expect((await approve(late, "user_2")).status).toBe(200);
    expect((await join({ needsApproval: true, userCode: late.user_code })).status).toBe(200);
    expect(await collect(late)).toMatchObject({ error: "access_denied" });
    expect(revoked).toEqual(["refresh-user_2"]);
  });

  it("leaves a sign-in on a person's own computer to any account", async () => {
    const code = await newCode();
    expect((await approve(code, "user_2")).status).toBe(200);
    expect((await collect(code)).access_token).toBeTruthy();
  });

  it("is done only with the sign-in of the computer's owner", async () => {
    const answers = [{ signedIn: true, userId: "user_1" }, { signedIn: true, userId: "user_2" }, { signedIn: true }];
    expect(answers.map((answer) => readSignInAnswer(JSON.stringify(answer), "user_1"))).toEqual(["signed_in", "signed_out", null]);
    now += MINUTE;
    brain = answers[1]!;
    expect(await askSignIn()).toEqual({ state: "signing_in" });
  });
});
