import React from "react";

import { readPages } from "../../../shared/musicPages";
import type { MusicItem, MusicPage } from "../../../shared/types/music";
import { filterItems, rememberSort, rememberedSort, sortItems, type MusicSort, type SortField } from "./musicSort";
import { errorText } from "./musicViewParts";

/** What was read of a list so far. `next`: where the rest starts, or null when all of it is here. */
export type ListPages = { items: MusicItem[]; total: number | null; next: number | null; loading: boolean; error: string | null };

const UNREAD: ListPages = { items: [], total: null, next: 0, loading: true, error: null };

/**
 * A long list, read page by page: the first page at once, more with `readOn()`,
 * and all of it as long as `whole` is true. Another `key` is another list. After an
 * error `readOn()` goes on from where it stopped. `once`: no item comes twice in
 * this list, so one that does was moved to the next page by a new item on top.
 */
export function useListPages(
  key: string,
  read: (offset: number, limit: number) => Promise<MusicPage>,
  whole: boolean,
  once = false,
): ListPages & { readOn: () => void } {
  const [state, setState] = React.useState({ key, pages: UNREAD });
  const latest = React.useRef({ read, whole, once });
  latest.current = { read, whole, once };
  const readOnRef = React.useRef<() => void>(() => {});
  React.useEffect(() => {
    const { read, once } = latest.current;
    const seen = new Set<string>();
    const isNew = (item: MusicItem) => !once || (!seen.has(item.id) && Boolean(seen.add(item.id)));
    let live = true;
    let busy = false;
    let pages = UNREAD;
    const show = (change: Partial<ListPages>) => {
      if (!live) return;
      pages = { ...pages, ...change };
      setState({ key, pages });
    };
    const readOn = async () => {
      if (busy || pages.next === null) return;
      busy = true;
      show({ loading: true, error: null });
      try {
        for await (const { page, next } of readPages(read, pages.next)) {
          show({ items: pages.items.concat(page.items.filter(isNew)), next, total: page.total ?? pages.total });
          // A page can hold nothing to show (all local files): then the next one is read too.
          if (!live || (!latest.current.whole && pages.items.length)) break;
        }
      } catch (error) {
        show({ error: errorText(error) });
      }
      busy = false;
      show({ loading: false });
    };
    readOnRef.current = () => void readOn();
    readOnRef.current();
    return () => {
      live = false;
    };
  }, [key]);
  React.useEffect(() => {
    if (whole) readOnRef.current();
  }, [whole, key]);
  const readOn = React.useCallback(() => readOnRef.current(), []);
  return { ...(state.key === key ? state.pages : UNREAD), readOn };
}

/**
 * The list as the page shows it, which is also what plays. An order made here
 * (`sort`) and a filter need the whole list, so nothing shows before that.
 */
export function useShownItems(pages: ListPages, sort: MusicSort | null, filter: string): MusicItem[] {
  const { items } = pages;
  const ready = pages.next === null || (!sort && !filter.trim());
  const sorted = React.useMemo(() => (!ready ? [] : sort ? sortItems(items, sort) : items), [items, ready, sort]);
  return React.useMemo(() => filterItems(sorted, filter), [sorted, filter]);
}

/** The order of one list (`place`), kept on this computer. */
export function useSort(place: string, fields: SortField[]): [MusicSort, (sort: MusicSort) => void] {
  const [chosen, setChosen] = React.useState<{ place: string; sort: MusicSort } | null>(null);
  const remembered = React.useMemo(() => rememberedSort(place, fields), [place, fields]);
  const choose = (sort: MusicSort) => {
    rememberSort(place, fields, sort);
    setChosen({ place, sort });
  };
  return [chosen?.place === place ? chosen.sort : remembered, choose];
}
