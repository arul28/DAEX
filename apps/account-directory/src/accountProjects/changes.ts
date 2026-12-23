import { reportCloudFailure } from "../cloud/store";

// One ephemeral notification channel per account. Only the cursor travels
// here. D1 remains authoritative across reconnects and object evictions.
export class ProjectChanges {
  private readonly waiting = new Set<() => void>();
  private latest = 0;

  async fetch(request: Request): Promise<Response> {
    const cursor = Number(new URL(request.url).searchParams.get("cursor"));
    if (request.method === "POST") {
      this.latest = Math.max(this.latest, cursor);
      for (const wake of this.waiting) wake();
      return new Response(null, { status: 204 });
    }
    if (cursor >= this.latest && this.waiting.size < 100) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiting.delete(wake);
          request.signal.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, 45_000);
        this.waiting.add(wake);
        request.signal.addEventListener("abort", wake, { once: true });
      });
    }
    return Response.json({ cursor: Math.max(cursor, this.latest) }, { headers: { "cache-control": "no-store" } });
  }
}

export async function notifyProjectChanges(env: { PROJECT_CHANGES?: DurableObjectNamespace }, userId: string, cursor: number) {
  const channel = env.PROJECT_CHANGES;
  if (!channel) return;
  try {
    const response = await channel.get(channel.idFromName(userId)).fetch("https://projects/changes?cursor=" + cursor, { method: "POST" });
    if (response.ok) return;
  } catch {
    // The committed cursor remains authoritative if the wake-up fails.
  }
  reportCloudFailure("account_project.notify_failed", { surface: "worker", component: "project-changes" }, "account_projects");
}
