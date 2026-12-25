/** How soon the music goes on after the last hold: a call that moves to another window, or two dictations in a row, are one pause. */
const RESUME_MS = 700;

/**
 * Music that gets out of the way: it pauses while the person dictates or is in a
 * voice call and goes on after that, and it pauses when a browser tab starts to
 * play sound.
 *
 * What the person does wins. Music they start while it is held keeps playing,
 * and music they touch while it is held does not start again by itself.
 */
export function createMusicMakeWay(args: {
  enabled: () => boolean;
  /** This computer's own player plays. */
  isPlaying: () => boolean;
  pause: () => Promise<unknown>;
  play: () => Promise<unknown>;
}) {
  const holds = new Set<string>();
  /** The music was paused for a hold, and goes on after it. */
  let paused = false;
  /** That pause was seen at the player: if it plays again now, someone started it. */
  let quiet = false;
  let touched = false;
  /** Told to pause, and it has not answered yet: once is enough, and Play has to wait for it. */
  let pausing: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  const pauseNow = () => {
    if (pausing || touched || !holds.size || !args.enabled() || !args.isPlaying()) return;
    paused = true;
    quiet = false;
    pausing = args.pause().then(() => {}, () => {}).finally(() => {
      pausing = null;
    });
  };

  return {
    hold: (who: string, on: boolean): void => {
      if (on === holds.has(who)) return;
      if (on) {
        if (timer) clearTimeout(timer);
        else if (!holds.size) touched = false;
        timer = null;
        holds.add(who);
        pauseNow();
        return;
      }
      holds.delete(who);
      if (holds.size) return;
      const ended = setTimeout(async () => {
        await pausing;
        // Held again while the pause was still on its way.
        if (timer !== ended) return;
        timer = null;
        if (paused && !touched) void args.play();
        paused = false;
      }, RESUME_MS);
      timer = ended;
      ended.unref?.();
    },
    /** The player reported something. A song that was still loading when the hold began pauses too. */
    playerChanged: (): void => {
      if (!args.isPlaying()) quiet = paused;
      // With a media key, which the player answers itself.
      else if (paused && quiet) touched = true;
      else pauseNow();
    },
    /** The person used the player, it was closed, or they left: the music does not go on by itself. */
    playerUsed: (): void => {
      touched = true;
    },
    /** Another sound started that has its own Play and Pause. Nobody knows when the music should go on, so it does not. */
    otherSound: (): void => {
      if (!args.enabled()) return;
      paused = false;
      if (args.isPlaying()) void args.pause();
    },
  };
}
