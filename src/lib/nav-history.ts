const MAX_HISTORY_ENTRIES = 50;

const NON_BROWSE_PREFIXES = [
  "/watch",
  "/auth",
  "/choose-catalogue",
  "/maintenance",
  "/forgot-password",
  "/reset-password",
];

function matchesPathPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function isBareChromePath(pathname: string): boolean {
  return (
    matchesPathPrefix(pathname, "/maintenance") ||
    matchesPathPrefix(pathname, "/choose-catalogue") ||
    matchesPathPrefix(pathname, "/watch") ||
    matchesPathPrefix(pathname, "/admin")
  );
}

function normalizeHref(href: string): string | null {
  if (!href || !href.startsWith("/")) return null;
  const hashIdx = href.indexOf("#");
  const withoutHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  return withoutHash || "/";
}

function extractPathname(href: string): string {
  const qIdx = href.indexOf("?");
  return qIdx >= 0 ? href.slice(0, qIdx) : href;
}

export function isBrowseableHref(href: string): boolean {
  const normalized = normalizeHref(href);
  if (!normalized) return false;
  const pathname = extractPathname(normalized);
  return !NON_BROWSE_PREFIXES.some((prefix) => matchesPathPrefix(pathname, prefix));
}

const browseStack: string[] = [];

/**
 * Records a settled in-app browse location so Back buttons can navigate
 * synchronously to the previous browse screen without ever bouncing back into
 * /watch/* or /auth or stalling on window.history.back().
 */
export function recordBrowseLocation(href: string): void {
  const normalized = normalizeHref(href);
  if (!normalized || !isBrowseableHref(normalized)) return;

  const top = browseStack[browseStack.length - 1];
  if (top === normalized) return;

  // If the user navigated back to the previous stack entry (e.g. via browser Back),
  // unwind the top entry instead of creating a cycle.
  if (browseStack.length >= 2 && browseStack[browseStack.length - 2] === normalized) {
    browseStack.pop();
    return;
  }

  browseStack.push(normalized);
  if (browseStack.length > MAX_HISTORY_ENTRIES) {
    browseStack.splice(0, browseStack.length - MAX_HISTORY_ENTRIES);
  }
}

/**
 * Resolves the immediate target URL for a Back button click and updates the
 * in-app browse stack so consecutive Back presses continue walking backwards.
 */
export function popPreviousBrowseLocation(currentHref: string, fallbackTo = "/"): string {
  const current = normalizeHref(currentHref);
  const safeFallback = normalizeHref(fallbackTo) ?? "/";

  while (browseStack.length > 0 && browseStack[browseStack.length - 1] === current) {
    browseStack.pop();
  }

  const prev = browseStack.pop();
  if (prev && prev !== current) {
    return prev;
  }

  return safeFallback;
}

export function getBrowseHistorySnapshot(): readonly string[] {
  return [...browseStack];
}

export function resetNavHistoryForTests(): void {
  browseStack.length = 0;
}
