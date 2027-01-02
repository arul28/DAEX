import { createVerifyBridge } from "../../../shared/verify/verifyBridge";
import { runAdeCloudAccountCall, type AdeCloudAccountCallFn } from "../../../shared/adeCloud/accountCalls";
import { webAccountCloudApi, type WebCloudApiHost } from "../account/cloudApi";
import { assertComputerTakesChange } from "./connectionWrites";
import { assertWebRuntimePinRoutable } from "./runtimePinGuard";
import type { AdapterInfra, AdeNamespace } from "./types";

/** The account server answers for settings and reviews; the connected computer for how its project starts. */
export function createVerifyNamespace(infra: AdapterInfra, accountClient: WebCloudApiHost): AdeNamespace<"verify"> {
  const { commands } = infra;
  const accountCall = ((call) => runAdeCloudAccountCall(webAccountCloudApi(accountClient), call)) as AdeCloudAccountCallFn;
  return createVerifyBridge(accountCall, async (action, args, pin) => {
    assertWebRuntimePinRoutable(`verify.${action}`, pin, infra);
    if (action !== "getStatus") assertComputerTakesChange(commands, `verify.${action}`, pin, "Verify");
    // A test of the app installs it first, which takes minutes.
    return await commands.call(`verify.${action}`, { ...args }, { idempotent: false, ...(action === "testBoot" ? { timeoutMs: 8 * 60_000 } : {}) });
  });
}
