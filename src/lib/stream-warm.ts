// Client-side playback startup accelerator:
// 1. Pre-warms server-side YoCinema Hop-1 CDN redirect cache while users view detail pages or hover Watch.
// 2. Injects `<link rel="preconnect">` for the resolved public HTTPS CDN origin (DNS + TCP + TLS ready before click).
// 3. Eagerly loads the `hls.js` module when HLS playback is detected so it doesn't stall first frame.
//
// Never starts the 2-minute free-preview timer and never receives or exposes playable URLs before auth.
import type Hls from "hls.js";

const WARM_TTL_MS = 1000 * 60 * 10; // 10 min (strictly within 12m fresh / 20m SWR server playUrlCache TTL)
const MAX_WARMED_KEYS = 100;
export const KNOWN_VIDEO_CDN_ORIGIN = "https://cdn.jeliostarrdev.qzz.io";
export const KNOWN_AXIS_STREAM_ORIGIN = "https://stream.yocinema.dpdns.org";

const warmedTargets = new Map<string, number>();
const preconnectedOrigins = new Set<string>();
let hlsModulePromise: Promise<typeof Hls> | null = null;
let lastPlayClickAtMs: number | null = null;

/** Records when the user clicked Play / Watch so VideoPlayer can measure true click-to-first-frame time. */
export function markPlayClickStart(): void {
  lastPlayClickAtMs = typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** Consumes the most recent Play-click timestamp if it happened within the last 20 seconds. */
export function consumePlayClickStart(): number | undefined {
  if (lastPlayClickAtMs === null) return undefined;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  const age = now - lastPlayClickAtMs;
  lastPlayClickAtMs = null;
  if (age >= 0 && age <= 20_000) {
    return now - age;
  }
  return undefined;
}

const LOCAL_RESUME_STORAGE_KEY = "ms_axis_resume_v1";
const MAX_LOCAL_RESUME_ENTRIES = 80;

type LocalResumeEntry = { pos: number; dur: number; updatedAt: number };

function readLocalResumeMap(): Record<string, LocalResumeEntry> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(LOCAL_RESUME_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, LocalResumeEntry>) : {};
  } catch {
    return {};
  }
}

/** Reads the last saved playback position (seconds) for an Axis movie/episode. */
export function getLocalResumePosition(key: string): number {
  const map = readLocalResumeMap();
  const entry = map[key];
  if (!entry || typeof entry.pos !== "number" || entry.pos <= 5) return 0;
  if (typeof entry.dur === "number" && entry.dur > 60 && entry.pos > entry.dur - 30) {
    return 0;
  }
  return Math.floor(entry.pos);
}

/** Persists the user's last playback position for an Axis movie/episode in localStorage. */
export function saveLocalResumePosition(key: string, positionSeconds: number, durationSeconds: number): void {
  if (typeof window === "undefined" || !key) return;
  if (!Number.isFinite(positionSeconds) || positionSeconds < 5) return;
  try {
    const map = readLocalResumeMap();
    const finished = Number.isFinite(durationSeconds) && durationSeconds > 60 && positionSeconds > durationSeconds - 30;
    if (finished) {
      delete map[key];
    } else {
      map[key] = {
        pos: Math.floor(positionSeconds),
        dur: Number.isFinite(durationSeconds) ? Math.floor(durationSeconds) : 0,
        updatedAt: Date.now(),
      };
    }
    const keys = Object.keys(map);
    if (keys.length > MAX_LOCAL_RESUME_ENTRIES) {
      keys
        .sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
        .slice(0, keys.length - MAX_LOCAL_RESUME_ENTRIES)
        .forEach((k) => delete map[k]);
    }
    window.localStorage.setItem(LOCAL_RESUME_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore private-mode / quota errors
  }
}

/** Eagerly loads and caches the `hls.js` module so VideoPlayer can attach immediately on mount. */
export function preloadHlsLibrary(): Promise<typeof Hls> {
  if (!hlsModulePromise) {
    hlsModulePromise = import("hls.js")
      .then((mod) => mod.default)
      .catch((err) => {
        hlsModulePromise = null;
        throw err;
      });
  }
  return hlsModulePromise;
}

/** Opens DNS + TCP + TLS early to a safe public HTTPS media CDN origin. */
export function preconnectMediaOrigin(
  originOrUrl: string | null | undefined,
  options?: { cors?: boolean },
): void {
  if (typeof document === "undefined" || !originOrUrl) return;
  let origin: string;
  try {
    const parsed = new URL(originOrUrl);
    if (parsed.protocol !== "https:") return;
    origin = parsed.origin;
  } catch {
    return;
  }

  if (preconnectedOrigins.has(origin)) return;
  preconnectedOrigins.add(origin);

  try {
    const head = document.head;
    if (!head) return;

    const preconnect = document.createElement("link");
    preconnect.rel = "preconnect";
    preconnect.href = origin;
    // Match the browser's connection pool: non-CORS for standard <video> MP4s, anonymous CORS for HLS/fetch
    if (options?.cors) {
      preconnect.crossOrigin = "anonymous";
    }
    head.appendChild(preconnect);

    const dnsPrefetch = document.createElement("link");
    dnsPrefetch.rel = "dns-prefetch";
    dnsPrefetch.href = origin;
    head.appendChild(dnsPrefetch);
  } catch {
    // Ignore DOM insertion errors in non-standard environments
  }
}

function getConfiguredStorageOrigin(): string | null {
  try {
    const raw = (import.meta.env?.["VITE_SUPABASE_URL"] as string | undefined)?.trim();
    if (!raw) return null;
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

const KNOWN_MUNOWATCH_CDN_ORIGINS = [
  "https://munotech2.b-cdn.net",
  "https://munotech3.b-cdn.net",
  "https://munotek-vault.b-cdn.net",
  "https://lunoluno.b-cdn.net",
  "https://harvetz.b-cdn.net",
  "https://nkuba.b-cdn.net",
  "https://munotech.b-cdn.net",
  "https://yuti.b-cdn.net",
  "https://munotek.b-cdn.net",
  "https://hertzner.b-cdn.net",
] as const;

/** Pre-opens DNS + TCP + TLS to the active storage and top streaming CDN origins before stream resolution completes. */
export function preconnectKnownVideoCdn(): void {
  const storageOrigin = getConfiguredStorageOrigin();
  if (storageOrigin) {
    preconnectMediaOrigin(storageOrigin);
  }
  for (const origin of KNOWN_MUNOWATCH_CDN_ORIGINS) {
    preconnectMediaOrigin(origin);
  }
}

/** Pre-opens DNS + TCP + TLS to the Axis Non-Translated stream CDN before stream resolution completes. */
export function preconnectKnownAxisCdn(): void {
  preconnectMediaOrigin(KNOWN_AXIS_STREAM_ORIGIN);
}

const AXIS_WARM_TTL_MS = 45_000; // 45s (strictly within 60s Axis stream cache TTL)

function shouldWarm(key: string, ttlMs = WARM_TTL_MS): boolean {
  const now = Date.now();
  const expiresAt = warmedTargets.get(key);
  if (expiresAt && now < expiresAt) return false;
  if (warmedTargets.size >= MAX_WARMED_KEYS) {
    const oldest = warmedTargets.keys().next().value;
    if (oldest !== undefined) warmedTargets.delete(oldest);
  }
  warmedTargets.set(key, now + ttlMs);
  return true;
}

function runWarm(
  key: string,
  payload: { movieId: string; movieSlug?: string } | { episodeId: string },
): void {
  if (typeof window === "undefined") return;
  preconnectKnownVideoCdn();
  if (!shouldWarm(key)) return;

  void import("./stream.functions")
    .then(({ warmStreamSource }) => warmStreamSource({ data: payload }))
    .then((res) => {
      if (res?.preconnectOrigin) {
        preconnectMediaOrigin(res.preconnectOrigin, { cors: Boolean(res.isHls) });
      }
      if (res?.isHls) {
        void preloadHlsLibrary().catch(() => {});
      }
    })
    .catch(() => {
      // Allow retry on next hover/view if warming failed transiently
      warmedTargets.delete(key);
    });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SLUG_RE = /^[a-zA-Z0-9_-]{1,160}$/;

export function warmMovieStream(
  movieId: string | null | undefined,
  movieSlug?: string | null | undefined,
): void {
  if (!movieId || !UUID_RE.test(movieId)) return;
  const cleanSlug =
    typeof movieSlug === "string" && SAFE_SLUG_RE.test(movieSlug.trim())
      ? movieSlug.trim()
      : undefined;
  runWarm(`movie:${movieId}`, cleanSlug ? { movieId, movieSlug: cleanSlug } : { movieId });
}

export function warmEpisodeStream(episodeId: string | null | undefined): void {
  if (!episodeId || !UUID_RE.test(episodeId)) return;
  runWarm(`episode:${episodeId}`, { episodeId });
}

/** Pre-warms a Non-Translated / Nollywood (Axis) stream on detail view so clicking Watch starts immediately. */
export function warmAxisStream(params: {
  detailPath: string | null | undefined;
  type: "movie" | "tv";
  season?: number | undefined;
  episode?: number | undefined;
}): void {
  if (typeof window === "undefined") return;
  const cleanPath = params.detailPath?.trim();
  if (!cleanPath) return;
  preconnectKnownAxisCdn();
  const key =
    params.type === "tv"
      ? `axis:tv:${cleanPath}:s${params.season ?? 1}e${params.episode ?? 1}`
      : `axis:movie:${cleanPath}`;
  if (!shouldWarm(key, AXIS_WARM_TTL_MS)) return;

  void import("./yocinema-axis.functions")
    .then(({ warmAxisStreamFn }) =>
      warmAxisStreamFn({
        data: {
          detailPath: cleanPath,
          type: params.type,
          ...(params.type === "tv"
            ? { season: params.season ?? 1, episode: params.episode ?? 1 }
            : {}),
        },
      }),
    )
    .then((res) => {
      if (res?.preconnectOrigin) {
        preconnectMediaOrigin(res.preconnectOrigin);
      }
    })
    .catch(() => {
      warmedTargets.delete(key);
    });
}

/** Exposed for unit tests to reset in-memory client warm tracking cleanly. */
export function resetStreamWarmState(): void {
  warmedTargets.clear();
  preconnectedOrigins.clear();
  lastPlayClickAtMs = null;
}
