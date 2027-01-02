/**
 * Where a boot with nothing to restore lands. The shared App renders its
 * project welcome surface on any app route while no project is open, so the
 * hosted client has no separate landing route, and no Hub.
 */
export const WELCOME_PATH = "/work";

/**
 * Whether this address asks for nothing by itself: `/`, or `WELCOME_PATH` with
 * no query. The signed-out page and the sign-in return both leave the tab
 * there, so a link that waits in storage goes on from it. A hash does not count.
 */
export function isPlainStart(pathname: string, search: string): boolean {
  return (pathname === "/" || pathname === WELCOME_PATH) && !search;
}

const APP_ROUTE_ROOTS = [
  "/work",
  // Activity is a modal, but its pathname is a real deep link the shell turns
  // back into one. Without these two a hard reload on the hosted client loses
  // the page the person was on.
  "/activity",
  "/attention",
  "/lanes",
  "/files",
  "/prs",
  "/history",
  "/automations",
  "/cto",
  "/settings",
  "/chats",
  // Lanes other accounts share with me: works with no machine of my own.
  "/shared",
  // DAEX Scouts: account data, listed with no computer of my own.
  "/bots",
  "/upstream",
  "/verify",
];

/** Whether the mounted App owns this path, so a reload may stay on it. */
export function isAppRoute(pathname: string): boolean {
  return APP_ROUTE_ROOTS.some((root) => pathname === root || pathname.startsWith(`${root}/`));
}
