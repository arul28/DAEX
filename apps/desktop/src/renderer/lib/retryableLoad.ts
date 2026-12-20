import { createElement, Fragment, useEffect, useState, type ComponentType, type ReactNode } from "react";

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

/**
 * A component loaded on first use whose failed load can be tried again.
 * `React.lazy` keeps a rejected load for good, so a chunk that failed once
 * would fail every "Try again". This one shows `fallback` while it loads,
 * throws a failure to the nearest error boundary, and loads again when that
 * boundary mounts it anew. The failure stays with the failed mount, so a load
 * that keeps failing is never retried in a loop.
 */
export function retryableLazy<P extends object>(
  load: () => Promise<ComponentType<P>>,
  fallback: ReactNode,
): ComponentType<P> {
  const module = retryableLoad(load);
  let loaded: ComponentType<P> | null = null;
  return function RetryableLazy(props: P) {
    const [state, setState] = useState<{ Component: ComponentType<P> } | { error: unknown } | null>(
      () => (loaded ? { Component: loaded } : null),
    );
    useEffect(() => {
      if (state) return;
      let live = true;
      module.get().then(
        (Component) => {
          loaded = Component;
          if (live) setState({ Component });
        },
        (error: unknown) => {
          if (live) setState({ error });
        },
      );
      return () => {
        live = false;
      };
    }, [state]);
    if (!state) return createElement(Fragment, null, fallback);
    if ("error" in state) throw state.error;
    return createElement(state.Component, props);
  };
}
