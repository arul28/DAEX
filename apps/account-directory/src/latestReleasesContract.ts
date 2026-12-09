/**
 * `GET /releases/latest`: the newest published ADE build on each track. Path
 * and response shape only: nothing here imports the Worker, so ADE Web can
 * import it (the phone reads the same two keys).
 *
 * Takes the account bearer. Not under `/cloud`: every signed-in account may
 * read it.
 */
export const LATEST_RELEASES_PATH = "/releases/latest";

/** A version per track, or null when that track was never read or is blocked. */
export type LatestReleasesResponse = {
  stable: string | null;
  beta: string | null;
  /**
   * Optional explicit stop signal when a track is actively halted or its target
   * version is revoked. Consumers that understand `blocked` clear any cached
   * update offer for that track instead of falling back to GitHub.
   */
  blocked?: {
    stable: boolean;
    beta: boolean;
  };
};
