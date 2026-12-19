/** The route the desktop's floating Live window loads. It renders only the bar, without the app shell. */
export const LIVE_BAR_PATH = "/live-bar";

/** Desktop builds route by hash (`#/live-bar`), browsers by path. */
export function isLiveBarLocation(location: Pick<Location, "pathname" | "hash">): boolean {
  return (
    location.pathname === LIVE_BAR_PATH ||
    location.hash === `#${LIVE_BAR_PATH}` ||
    location.hash.startsWith(`#${LIVE_BAR_PATH}?`)
  );
}
