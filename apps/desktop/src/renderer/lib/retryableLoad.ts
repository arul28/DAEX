/**
 * A lazy load shared by every caller while it is pending or done, and dropped
 * when it fails, so the next caller tries again instead of every caller
 * failing until a restart. `forget` drops a loaded value that later went bad.
 */
export function retryableLoad<T>(load: () => Promise<T>): { get: () => Promise<T>; forget: () => void } {
  let current: Promise<T> | null = null;
  return {
    get() {
      if (!current) {
        const attempt = load();
        current = attempt;
        attempt.catch(() => {
          if (current === attempt) current = null;
        });
      }
      return current;
    },
    forget() {
      current = null;
    },
  };
}
