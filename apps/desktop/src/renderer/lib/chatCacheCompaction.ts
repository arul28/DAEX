// Register once per renderer module, including lazily loaded highlighters.
// The chat view's existing quiet period and idle callback own the schedule.
const compactors = new Set<() => void>();

export function registerChatCacheCompactor(compact: () => void): void {
  compactors.add(compact);
}

export function compactChatCaches(): void {
  for (const compact of compactors) compact();
}
