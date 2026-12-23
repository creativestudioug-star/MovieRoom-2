// Client-side navigation history, pre-watch return target, and scroll-position restoration.
// Persists in sessionStorage so refreshes, mobile back gestures, and SPA back buttons
// always restore the true previous page, search query, filters, selected season, and scroll position.

const MAX_BROWSE_HISTORY = 40;
const MAX_SCROLL_ENTRIES = 60;

const STACK_STORAGE_KEY = "ms:nav:browse-stack:v2";
const SCROLL_STORAGE_KEY = "ms:nav:scroll-map:v2";
const PRE_WATCH_STORAGE_KEY = "ms:nav:pre-watch:v2";

let browseStack: string[] = [];
let scrollMap: Record<string, number> = {};
let preWatchBrowseHref: string | null = null;
let hydratedFromStorage = false;
let pendingScrollRestoreHref: string | null = null;

function ensureHydrated(): void {
  if (hydratedFromStorage || typeof window === "undefined") return;
  hydratedFromStorage = true;
  try {
    const rawStack = window.sessionStorage.getItem(STACK_STORAGE_KEY);
    if (rawStack) {
      const parsed = JSON.parse(rawStack) as unknown;
      if (Array.isArray(parsed)) {
        browseStack = parsed
          .filter((v): v is string => typeof v === "string" && v.startsWith("/") && !v.startsWith("//"))
          .slice(-MAX_BROWSE_HISTORY);
      }
    }
    const rawScroll = window.sessionStorage.getItem(SCROLL_STORAGE_KEY);
    if (rawScroll) {
      const parsed = JSON.parse(rawScroll) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const cleanMap: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
            cleanMap[k] = Math.floor(v);
          }
        }
        scrollMap = cleanMap;
      }
    }
    const rawPreWatch = window.sessionStorage.getItem(PRE_WATCH_STORAGE_KEY);
    if (rawPreWatch && rawPreWatch.startsWith("/") && !rawPreWatch.startsWith("//")) {
      preWatchBrowseHref = rawPreWatch;
    }
  } catch {
    // Ignore storage access failures in private browsing
  }
}

function persistState(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(STACK_STORAGE_KEY, JSON.stringify(browseStack.slice(-MAX_BROWSE_HISTORY)));
    const entries = Object.entries(scrollMap).slice(-MAX_SCROLL_ENTRIES);
    window.sessionStorage.setItem(SCROLL_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
    if (preWatchBrowseHref) {
      window.sessionStorage.setItem(PRE_WATCH_STORAGE_KEY, preWatchBrowseHref);
    } else {
      window.sessionStorage.removeItem(PRE_WATCH_STORAGE_KEY);
    }
  } catch {
    // Ignore quota errors
  }
}

/**
 * Normalizes an internal href so trailing empty "?" or "#" don't create duplicate entries.
 */
export function normalizeHref(href: string): string {
  const trimmed = (href || "/").trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  const withoutHash = trimmed.split("#")[0] || "/";
  return withoutHash.endsWith("?") ? withoutHash.slice(0, -1) || "/" : withoutHash;
}

export function getPathnameOf(href: string): string {
  const normalized = normalizeHref(href);
  return normalized.split("?")[0] || "/";
}

/**
 * Returns true for full-screen / distraction-free routes that should hide global chrome
 * (Navbar, Footer, etc.) and should NOT be pushed into the browse-back stack.
 */
export function isBareChromePath(pathname: string): boolean {
  return (
    pathname === "/auth" ||
    pathname.startsWith("/auth/") ||
    pathname === "/watch" ||
    pathname.startsWith("/watch/") ||
    pathname === "/reset-password" ||
    pathname.startsWith("/reset-password/")
  );
}

/**
 * Records a user-facing browse location (e.g. "/", "/movies?genre=action", "/series/slug?season=2", "/search?q=...").
 * If only search params on the same pathname changed (e.g. typing search text, switching filters, or picking a season),
 * updates the top entry in place so Back returns to the previous page rather than stepping through every keystroke.
 */
export function recordBrowseLocation(href: string): void {
  ensureHydrated();
  const normalized = normalizeHref(href);
  const pathname = getPathnameOf(normalized);
  if (isBareChromePath(pathname)) return;

  preWatchBrowseHref = normalized;

  const top = browseStack[browseStack.length - 1];
  if (top === normalized) {
    persistState();
    return;
  }

  if (top && getPathnameOf(top) === pathname) {
    // Same route with updated filters/search/season — update in-place without adding duplicate history
    browseStack[browseStack.length - 1] = normalized;
    persistState();
    return;
  }

  // If the user navigated back to an earlier entry in our stack (e.g. via Browser/Phone Back),
  // unwind the stack cleanly to that entry instead of pushing a duplicate forward entry.
  const existingIdx = browseStack.lastIndexOf(normalized);
  if (existingIdx >= 0 && existingIdx >= browseStack.length - 3) {
    browseStack = browseStack.slice(0, existingIdx + 1);
    persistState();
    return;
  }

  browseStack.push(normalized);
  if (browseStack.length > MAX_BROWSE_HISTORY) {
    browseStack.shift();
  }
  persistState();
}

export function saveScrollPosition(href: string, scrollY: number): void {
  ensureHydrated();
  const normalized = normalizeHref(href);
  if (isBareChromePath(getPathnameOf(normalized))) return;
  if (!Number.isFinite(scrollY) || scrollY < 0) return;
  scrollMap[normalized] = Math.floor(scrollY);
  const keys = Object.keys(scrollMap);
  if (keys.length > MAX_SCROLL_ENTRIES) {
    for (const oldKey of keys.slice(0, keys.length - MAX_SCROLL_ENTRIES)) {
      delete scrollMap[oldKey];
    }
  }
  persistState();
}

export function getSavedScrollPosition(href: string): number | null {
  ensureHydrated();
  const normalized = normalizeHref(href);
  const exact = scrollMap[normalized];
  if (typeof exact === "number" && Number.isFinite(exact)) return exact;
  return null;
}

export function markPendingScrollRestore(href: string): void {
  pendingScrollRestoreHref = normalizeHref(href);
}

export function consumePendingScrollRestore(href: string): number | null {
  const normalized = normalizeHref(href);
  if (pendingScrollRestoreHref && pendingScrollRestoreHref === normalized) {
    pendingScrollRestoreHref = null;
    return getSavedScrollPosition(normalized);
  }
  return null;
}

/**
 * Returns the exact page the user came from before entering `/watch/*` (preserving search query,
 * category filters, selected season, etc.), falling back to the movie/series details page,
 * and using `/` ONLY when no details page exists.
 */
export function getPreWatchBrowseHref(fallbackDetailHref?: string): string {
  ensureHydrated();
  if (preWatchBrowseHref && !isBareChromePath(getPathnameOf(preWatchBrowseHref))) {
    return preWatchBrowseHref;
  }
  for (let i = browseStack.length - 1; i >= 0; i--) {
    const candidate = browseStack[i];
    if (candidate && !isBareChromePath(getPathnameOf(candidate))) {
      return candidate;
    }
  }
  const safeFallback = normalizeHref(fallbackDetailHref || "/");
  return isBareChromePath(getPathnameOf(safeFallback)) ? "/" : safeFallback;
}

/**
 * Returns true if we have a distinct previous internal browse location before `currentHref`.
 */
export function hasInternalPreviousLocation(currentHref: string): boolean {
  ensureHydrated();
  const current = normalizeHref(currentHref);
  const currentPath = getPathnameOf(current);
  for (let i = browseStack.length - 1; i >= 0; i--) {
    const candidate = browseStack[i];
    if (!candidate) continue;
    if (candidate !== current && getPathnameOf(candidate) !== currentPath) {
      return true;
    }
  }
  return false;
}

/**
 * Pops back to the previous distinct browse location (falling back to `fallbackTo`, e.g.
 * movie/series details page, or `/` only when no details page exists).
 */
export function popPreviousBrowseLocation(currentHref: string, fallbackTo = "/"): string {
  ensureHydrated();
  const current = normalizeHref(currentHref);
  const currentPath = getPathnameOf(current);

  while (browseStack.length > 0) {
    const top = browseStack[browseStack.length - 1];
    if (!top) {
      browseStack.pop();
      continue;
    }
    if (top === current || getPathnameOf(top) === currentPath) {
      browseStack.pop();
      continue;
    }
    break;
  }

  const previous = browseStack[browseStack.length - 1];
  if (previous && previous !== current && getPathnameOf(previous) !== currentPath) {
    preWatchBrowseHref = previous;
    markPendingScrollRestore(previous);
    persistState();
    return previous;
  }

  const safeFallback = normalizeHref(fallbackTo);
  const resolved = safeFallback && safeFallback !== current ? safeFallback : "/";
  markPendingScrollRestore(resolved);
  persistState();
  return resolved;
}

export function peekPreviousBrowseLocation(currentHref: string, fallbackTo = "/"): string {
  ensureHydrated();
  const current = normalizeHref(currentHref);
  const currentPath = getPathnameOf(current);
  for (let i = browseStack.length - 1; i >= 0; i--) {
    const candidate = browseStack[i];
    if (candidate && candidate !== current && getPathnameOf(candidate) !== currentPath) {
      return candidate;
    }
  }
  return normalizeHref(fallbackTo);
}

/**
 * Navigates back exactly one real page on the first click:
 * - If a player fullscreen entry (`__msPlayerFs`) is sitting on top of `window.history`,
 *   skips it (`history.go(-2)`) so the user never has to click Back twice.
 * - Cancels automatically on `popstate` when the URL changes.
 * - If browser history is stuck on a duplicate same-URL entry and never moves within 150ms,
 *   calls `navigateFallback(safeTarget)` so one click always navigates back.
 */
export function performSingleClickBack(
  fallbackTarget: string,
  navigateFallback: (target: string) => void,
): void {
  const safeTarget =
    fallbackTarget && fallbackTarget.startsWith("/") && !fallbackTarget.startsWith("//")
      ? fallbackTarget
      : "/";

  if (typeof window === "undefined") {
    navigateFallback(safeTarget);
    return;
  }

  const startHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const state = window.history.state as { __msPlayerFs?: boolean } | null;
  const hasStaleFs = Boolean(state?.__msPlayerFs);
  const steps = hasStaleFs && window.history.length > 2 ? -2 : -1;

  if (hasStaleFs && window.history.length <= 2) {
    navigateFallback(safeTarget);
    return;
  }

  let settled = false;
  let timer = 0;

  function cleanup() {
    window.removeEventListener("popstate", onPopState);
    if (timer) window.clearTimeout(timer);
  }

  function onPopState() {
    const nowHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nowHref !== startHref) {
      settled = true;
      cleanup();
    }
  }

  window.addEventListener("popstate", onPopState);
  timer = window.setTimeout(() => {
    cleanup();
    if (settled) return;
    const nowHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nowHref === startHref) {
      navigateFallback(safeTarget);
    }
  }, 150);

  if (steps === -2) {
    window.history.go(-2);
  } else {
    window.history.back();
  }
}

/** Reset helper for unit tests. */
export function _resetBrowseHistoryForTests(): void {
  browseStack = [];
  scrollMap = {};
  preWatchBrowseHref = null;
  pendingScrollRestoreHref = null;
  hydratedFromStorage = true;
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.removeItem(STACK_STORAGE_KEY);
      window.sessionStorage.removeItem(SCROLL_STORAGE_KEY);
      window.sessionStorage.removeItem(PRE_WATCH_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
}
