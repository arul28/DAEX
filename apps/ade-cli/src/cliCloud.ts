import { CliToolError, isActionRecord, unwrapActionEnvelope, unwrapToolResult } from "./lib/cliActionResult";

/** Follow only the job the initial command started. Never retry the paid operation. */
export async function followCloudMake(
  initial: unknown,
  options: { wait: boolean; json: boolean },
  readStatus: (requestId: string) => Promise<unknown>,
): Promise<unknown> {
  const job = unwrapActionEnvelope(initial);
  if (!isActionRecord(job) || job.status !== "needs_approval" || typeof job.requestId !== "string") return initial;
  if (process.env.ADE_REMOTE_MCP_CONNECTION_ID || (!options.wait && (options.json || !process.stdout.isTTY))) return initial;

  const requestId = job.requestId;
  const resume = `daex cloud make-status ${requestId}`;
  const deadline = Date.now() + 75 * 60_000;
  let lastUrl: string | null = null;
  let current = job;
  while (true) {
    if (current.done === true || current.stage === "failed") {
      if (current.error || current.stage === "failed") {
        throw new CliToolError(String(current.error || current.message || "Cloud setup failed."), { requestId });
      }
      return current.result;
    }
    if (typeof current.approvalUrl === "string" && current.approvalUrl !== lastUrl) {
      lastUrl = current.approvalUrl;
      process.stderr.write(`Approve the new computer's sign-in in your browser.\n${lastUrl}\n`);
    } else if (current === job) {
      process.stderr.write(`Waiting for the sign-in link. Check progress with ${resume}.\n`);
    }
    if (Date.now() >= deadline) throw new CliToolError(`Stopped waiting. Check progress with ${resume}.`, { requestId });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const next = unwrapActionEnvelope(unwrapToolResult(await readStatus(requestId)));
    if (!isActionRecord(next) || next.requestId !== requestId) {
      throw new CliToolError(`Unexpected Cloud status. Check progress with ${resume}.`, { requestId });
    }
    current = next;
  }
}
