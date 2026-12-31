/**
 * The person's own GitHub for DAEX Upstream. A pull request to a project
 * comes from the person's GitHub account, and the DAEX GitHub App can't open
 * one in a repository whose owner did not install it. So Upstream has its own
 * small sign-in (`UPSTREAM_GITHUB_APP`, public repositories only). It stays on
 * this server, which gives the token out only for a project the account has a
 * task in, and never to a browser. Every other GitHub login goes first: a
 * computer asks for this one only when the account keeps none
 * (`githubUpstreamCredential.ts`).
 */

import { answerToken, githubNotConnected, handleDisconnect, openSignIn, readSignIn } from "../githubApp/routes";
import { githubAppRuntime, loadGrant, overLimit, UPSTREAM_GITHUB_APP, type GithubAppEnv } from "../githubApp/grants";
import { GITHUB_APP_SIGN_IN_LIMIT_PER_10_MIN } from "../githubApp/contract";
import { parseReturnTo } from "../githubApp/signInHelpers";
import { trustedWebClientOrigins } from "../trustedOrigin";
import { readVaultGit, type RelayEnv } from "./accountVault";
import { CLOUD_PATHS, type CloudUpstreamGithub, type CloudUpstreamGithubSignIn, type CloudUpstreamGithubStart, type CloudUpstreamGithubStarted } from "./contract";
import { badRequest, fail, json, readJson, tooManyRequests } from "./http";
import { takeRequest, type CloudEnv } from "./store";
import { isUpstreamRepo } from "./upstreamRules";

/** Every route under `CLOUD_PATHS.upstreamGithub`. `hasTask`: the account has a task in this project that is not over. */
export async function routeUpstreamGithub(
  request: Request, url: URL, path: string, env: CloudEnv, userId: string, now: number, hasTask: (repo: string) => Promise<boolean>,
): Promise<Response | null> {
  const route = `${request.method} ${path}`;
  const rt = await githubAppRuntime(env as GithubAppEnv, UPSTREAM_GITHUB_APP);
  if (route === `GET ${CLOUD_PATHS.upstreamGithub}`) {
    if (!await takeRequest(env, userId, "upstream_reads", now)) return tooManyRequests();
    const [git, grant] = await Promise.all([readVaultGit(env as RelayEnv, request.headers.get("authorization")), rt ? loadGrant(rt, userId) : null]);
    const state: CloudUpstreamGithub["state"] = git === "ok" ? "own"
      : grant ? (grant.state === "active" ? "connected" : "ended")
        : rt && git === "none" ? "none" : "unknown";
    const shown = state === "own" ? null : grant;
    return json({ state, login: shown?.github_login ?? null, githubId: shown?.github_user_id ?? null } satisfies CloudUpstreamGithub);
  }
  if (!rt) return fail("github_app_not_configured", "GitHub sign-in is not set up on this server yet.", 503);
  switch (route) {
    case `POST ${CLOUD_PATHS.upstreamGithub}`: {
      const start = await readJson(request) as Partial<CloudUpstreamGithubStart> | null;
      if (start?.client !== "desktop" && start?.client !== "web") return badRequest("Say which DAEX app is signing in: desktop or web.");
      const returnTo = start.client === "web" ? parseReturnTo(start.returnTo, trustedWebClientOrigins(env)) : null;
      if (returnTo === false) return badRequest("The return address must be a page of the DAEX web app.");
      if (await overLimit(env.DB, userId, "upstream_sign_in", GITHUB_APP_SIGN_IN_LIMIT_PER_10_MIN, 10 * 60_000, now)) return tooManyRequests();
      const { signInId, authorizeUrl } = await openSignIn(rt, {
        userId, client: start.client, returnTo, connectMode: "oauth_reauth", pickAccount: start.pickAccount === true, callbackOrigin: env.UPSTREAM_GITHUB_CALLBACK_ORIGIN?.trim() || url.origin, now,
      });
      return json({ signInId, authorizeUrl } satisfies CloudUpstreamGithubStarted, 201);
    }
    case `GET ${CLOUD_PATHS.upstreamGithubSignIn}`: {
      const read = await readSignIn(rt, userId, url.searchParams.get("id") ?? "", now);
      return read ? json({ status: read.status, denied: read.resultCode === "denied" } satisfies CloudUpstreamGithubSignIn) : fail("not_found", "That sign-in is not there any more.", 404);
    }
    case `DELETE ${CLOUD_PATHS.upstreamGithub}`: {
      const response = await handleDisconnect(rt, userId, now);
      if (response.ok) {
        // A GitHub page that is still open does not connect the account again. The sweep deletes a token that one holds.
        await env.DB.prepare(`update ${rt.app.signIns} set status = 'expired', confirm_hash = null where user_id = ? and status in ('pending', 'confirming')`).bind(userId).run();
      }
      return response;
    }
    case `POST ${CLOUD_PATHS.upstreamGithubToken}`: {
      if (request.headers.has("origin")) return fail("origin_not_allowed", "Only a computer can ask for this.", 403);
      if (!await takeRequest(env, userId, "upstream_reads", now)) return tooManyRequests();
      const body = await readJson(request);
      if (typeof body?.repo !== "string" || !isUpstreamRepo(body.repo)) return badRequest("Name the project.");
      return await hasTask(body.repo) ? answerToken(rt, userId, body, now) : githubNotConnected();
    }
    default:
      return null;
  }
}
