// Client-side last-successful snapshot cache for public YoCinema catalogue & search data.
// Enables instant SWR display on mount while TanStack Query refreshes fresh data in the background.
// SECURITY: Only store public catalogue, filter, trending, and search data here — never private user data or stream URLs.

const PREFIX = "ms_axis_snap_v1:";
const INDEX_KEY = `${PREFIX}__index`;
const MAX_SNAPSHOTS = 24;
const MAX_ENTRY_CHARS = 350_000;

type StoredSnapshot<T> = {
  updatedAt: number;
  data: T;
};

type SnapshotIndexEntry = {
  key: string;
  updatedAt: number;
};

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readIndex(storage: Storage): SnapshotIndexEntry[] {
  try {
    const raw = storage.getItem(INDEX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(
          (e): e is SnapshotIndexEntry =>
            Boolean(e) && typeof e.key === "string" && typeof e.updatedAt === "number",
        )
      : [];
  } catch {
    return [];
  }
}

export function normalizeSearchCacheKey(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

export function readAxisSnapshot<T>(key: string, maxAgeMs = 24 * 60 * 60 * 1000): StoredSnapshot<T> | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(`${PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSnapshot<T>> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.updatedAt !== "number" ||
      !("data" in parsed)
    ) {
      return null;
    }
    if (Date.now() - parsed.updatedAt > maxAgeMs) {
      return null;
    }
    return {
      updatedAt: parsed.updatedAt,
      data: parsed.data as T,
    };
  } catch {
    return null;
  }
}

export function writeAxisSnapshot<T>(key: string, data: T): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const payload: StoredSnapshot<T> = {
      updatedAt: Date.now(),
      data,
    };
    const serialized = JSON.stringify(payload);
    if (serialized.length > MAX_ENTRY_CHARS) return;

    const index = readIndex(storage).filter((entry) => entry.key !== key);
    index.push({ key, updatedAt: payload.updatedAt });
    while (index.length > MAX_SNAPSHOTS) {
      const oldest = index.shift();
      if (oldest) {
        storage.removeItem(`${PREFIX}${oldest.key}`);
      }
    }

    storage.setItem(`${PREFIX}${key}`, serialized);
    storage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    // Ignore storage quota or private-mode errors silently
  }
}

export type AxisLocalSubjectLike = {
  title: string;
  subjectId: string;
  subjectType: number;
  type: "movie" | "tv" | "animation" | string;
  detailPath: string;
  genre: string;
  imdbRating: string;
  country: string;
  description: string;
  releaseDate: string;
  duration: number;
  cover: string;
  bannerImage?: string;
  hasResource: boolean;
};

function isAxisSubjectCandidate(val: unknown): val is AxisLocalSubjectLike {
  if (!val || typeof val !== "object") return false;
  const o = val as Record<string, unknown>;
  return (
    typeof o["detailPath"] === "string" &&
    o["detailPath"].length > 0 &&
    typeof o["title"] === "string" &&
    o["title"].length > 0 &&
    o["hasResource"] !== false
  );
}

function collectSubjectsFromSnapshotData(data: unknown, out: Map<string, AxisLocalSubjectLike>): void {
  if (!data || typeof data !== "object") return;
  const obj = data as Record<string, unknown>;

  const pushArray = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (isAxisSubjectCandidate(item) && !out.has(item.detailPath)) {
        out.set(item.detailPath, item);
      }
    }
  };

  // Search / browse / trending snapshot shapes
  pushArray(obj["results"]);
  pushArray(obj["items"]);

  // Nested `{ ok: true, data: ... }` shapes (home / browse)
  const nested = obj["data"];
  if (nested && typeof nested === "object") {
    const n = nested as Record<string, unknown>;
    pushArray(n["results"]);
    pushArray(n["items"]);
    pushArray(n["banners"]);
    if (Array.isArray(n["sections"])) {
      for (const sec of n["sections"]) {
        if (sec && typeof sec === "object") {
          pushArray((sec as Record<string, unknown>)["items"]);
        }
      }
    }
  }
}

/**
 * Instant (<1ms) client-side search across already-cached Axis snapshots (home, trending,
 * browse, and recent searches) so Non-Translated search bars show matches immediately on keystroke.
 */
export function searchLocalAxisSnapshots(rawQuery: string, limit = 10): AxisLocalSubjectLike[] {
  const q = normalizeSearchCacheKey(rawQuery);
  if (!q) return [];
  const storage = getStorage();
  if (!storage) return [];

  const tokens = q.split(" ").filter(Boolean);
  if (tokens.length === 0) return [];

  const index = readIndex(storage);
  const pool = new Map<string, AxisLocalSubjectLike>();

  // Include cached Axis homepage session snapshot (if present) for 0ms hits on homepage titles
  try {
    const rawHome = window.sessionStorage?.getItem("ms_axis_home_snapshot_v1");
    if (rawHome) {
      const parsedHome = JSON.parse(rawHome) as { data?: unknown } | null;
      if (parsedHome && typeof parsedHome === "object" && "data" in parsedHome) {
        collectSubjectsFromSnapshotData({ data: parsedHome.data }, pool);
      }
    }
  } catch {
    // Ignore sessionStorage access restrictions
  }

  // Scan most-recently-written localStorage snapshots first
  for (let i = index.length - 1; i >= 0; i--) {
    const entry = index[i];
    if (!entry) continue;
    try {
      const raw = storage.getItem(`${PREFIX}${entry.key}`);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Partial<StoredSnapshot<unknown>> | null;
      if (parsed && typeof parsed === "object" && "data" in parsed) {
        collectSubjectsFromSnapshotData(parsed.data, pool);
      }
    } catch {
      // Ignore malformed entry
    }
  }

  if (pool.size === 0) return [];

  const scored: Array<{ score: number; item: AxisLocalSubjectLike }> = [];
  for (const item of pool.values()) {
    const titleLower = item.title.toLowerCase();
    const genreLower = typeof item.genre === "string" ? item.genre.toLowerCase() : "";
    const countryLower = typeof item.country === "string" ? item.country.toLowerCase() : "";
    const releaseLower =
      typeof item.releaseDate === "string" ? item.releaseDate.toLowerCase() : "";
    const hay = `${titleLower} ${genreLower} ${countryLower} ${releaseLower}`;
    let ok = true;
    for (let i = 0; i < tokens.length; i++) {
      if (!hay.includes(tokens[i]!)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;

    let score = 10;
    if (titleLower === q) score += 120;
    else if (titleLower.startsWith(q)) score += 85;
    else if (titleLower.includes(q)) score += 60;
    else {
      for (const tok of tokens) {
        if (titleLower.includes(tok)) score += 20;
      }
    }
    scored.push({ score, item });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (Number(b.item.imdbRating) || 0) - (Number(a.item.imdbRating) || 0),
  );
  return scored.slice(0, limit).map((s) => s.item);
}

