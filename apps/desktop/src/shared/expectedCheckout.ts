import { createHash } from "node:crypto";

/** Bind a repaired list read to the host's exact checkout without echoing an
 * origin URL (which can contain credentials) or a local path in the request. */
export function checkoutDigest(projectId: string, rootPath: string, origin: string): string {
  return createHash("sha256").update(JSON.stringify([projectId, rootPath, origin.trim()])).digest("hex");
}

export function isCheckoutListRead(domain: unknown, action: unknown): boolean {
  return (action === "list" && (domain === "lane" || domain === "session")) || (domain === "pr" && action === "listAll");
}
