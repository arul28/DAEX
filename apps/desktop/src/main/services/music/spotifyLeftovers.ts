import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Deletes what versions before this one kept for Spotify, when they signed in
 * to it themselves: the encrypted sign-in and the web profile of the player.
 * (Its Client ID leaves with the settings file's next write.)
 *
 * What is still there is what is left to do, so a run that is cut off or finds
 * a file in use goes on at the next start.
 */
export async function removeOldSpotifySignIn(args: {
  userDataDir: string;
  hostExecutable: string | null;
  platform?: NodeJS.Platform;
  logger?: { warn: (event: string, data?: Record<string, unknown>) => void };
}): Promise<void> {
  const attempt = async (what: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      args.logger?.warn("music.spotify_leftover_kept", { what, error: error instanceof Error ? error.message : String(error) });
    }
  };
  for (const name of ["spotify-session.enc", "spotify-session.enc.tmp"]) {
    await attempt(name, () => fs.rm(path.join(args.userDataDir, "music-player", name), { force: true }));
  }
  const profile = path.join(args.userDataDir, "music-player-spotify");
  await attempt("profile", async () => {
    if (!(await fs.stat(profile).catch(() => null))) return;
    // WebKit keeps a Mac player's cookies outside the profile folder, under a
    // name made from its path. Only the host can delete them, and the folder is
    // the sign that they are there: it goes last.
    if ((args.platform ?? process.platform) === "darwin" && args.hostExecutable) {
      const host = args.hostExecutable;
      await new Promise<void>((resolve, reject) => {
        execFile(host, ["--forget-store", "--udf", profile], { timeout: 30_000, windowsHide: true }, (error) => (error ? reject(error) : resolve()));
      });
    }
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });
}
