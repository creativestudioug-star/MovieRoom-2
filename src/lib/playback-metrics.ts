// Client-side video playback quality selection & performance telemetry collector.
// Measures: stream info fetch time, player init time, time to first frame, buffering frequency/duration,
// and playback/stream errors. Sends zero PII, tokens, or signed URLs.

export type PlaybackFormat = "hls" | "mp4" | "unknown";
export type PlaybackProvider =
  | "munowatch"
  | "yocinema"
  | "axis"
  | "bunny"
  | "storage"
  | "direct"
  | "live"
  | "unknown";
export type PlaybackEventKind = "startup" | "rebuffer" | "error" | "stream-fail" | "summary";

export type NetworkHint = {
  saveData?: boolean | undefined;
  effectiveType?: string | undefined;
  downlink?: number | undefined;
  isMobile?: boolean | undefined;
};

export type QualityCandidate = {
  resolution: number;
  url: string;
  sizeMb?: number | null | undefined;
};

export type PlaybackTelemetryContext = {
  provider?: PlaybackProvider | undefined;
  mediaType?: "movie" | "episode" | "axis" | "live" | undefined;
  streamFetchMs?: number | undefined;
  clickStartedAt?: number | undefined;
};

export type PlaybackMetricPayload = {
  kind: PlaybackEventKind;
  path: string;
  provider: PlaybackProvider;
  format: PlaybackFormat;
  streamFetchMs?: number | undefined;
  playerInitMs?: number | undefined;
  timeToFirstFrameMs?: number | undefined;
  rebufferCount?: number | undefined;
  rebufferDurationMs?: number | undefined;
  resolution?: number | undefined;
  errorCode?: string | undefined;
  deviceType: "mobile" | "tablet" | "desktop";
  connectionType: "4g" | "3g" | "2g" | "slow-2g" | "unknown";
  timestamp: number;
};

/** Reads browser Network Information hints safely (graceful fallback on Safari/Firefox). */
export function readNetworkHint(): NetworkHint {
  const isMobile = typeof window !== "undefined" ? window.innerWidth < 768 : undefined;
  if (typeof navigator === "undefined") {
    return isMobile !== undefined ? { isMobile } : {};
  }
  const conn = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string; downlink?: number };
  }).connection;
  if (!conn) {
    return isMobile !== undefined ? { isMobile } : {};
  }
  return {
    saveData: Boolean(conn.saveData),
    effectiveType: typeof conn.effectiveType === "string" ? conn.effectiveType : undefined,
    downlink: typeof conn.downlink === "number" && Number.isFinite(conn.downlink) ? conn.downlink : undefined,
    isMobile,
  };
}

/**
 * Selects the lightest available MP4 rendition (preferring 360p or the smallest positive resolution)
 * so playback starts as fast as possible with minimal initial buffering.
 */
export function selectLowestMp4Quality<T extends QualityCandidate>(qualities: T[]): T | null {
  if (!qualities.length) return null;
  const withRes = qualities.filter((q) => typeof q.resolution === "number" && q.resolution > 0);
  if (withRes.length === 0) return qualities[0] ?? null;
  const sortedAsc = [...withRes].sort((a, b) => a.resolution - b.resolution);
  const p360 = sortedAsc.find((q) => q.resolution === 360);
  return p360 ?? sortedAsc[0] ?? null;
}

/**
 * Selects the starting MP4 quality for Auto mode.
 * Always starts from the lowest available rendition (preferring 360p) so videos begin playing
 * immediately instead of stalling while loading 720p/1080p MP4 headers; the player can then
 * adjust upward automatically once playback is running smoothly.
 */
export function selectAdaptiveMp4Quality<T extends QualityCandidate>(
  qualities: T[],
  _hint: NetworkHint = readNetworkHint(),
  maxAutoResolution = 1080,
): T | null {
  if (!qualities.length) return null;
  const maxRes = Math.min(1080, Math.max(360, maxAutoResolution));
  const capped = qualities.filter((q) => q.resolution > 0 && q.resolution <= maxRes);
  if (capped.length > 0) {
    return selectLowestMp4Quality(capped);
  }
  return selectLowestMp4Quality(qualities);
}

/**
 * Picks the next single quality tier above `currentResolution` when Auto mode has confirmed
 * steady playback and strong bandwidth headroom. Never exceeds `maxResolution` or jumps straight
 * from 360p to 1080p.
 */
export function selectNextHigherMp4Quality<T extends QualityCandidate>(
  qualities: T[],
  currentResolution: number,
  hint: NetworkHint = readNetworkHint(),
  maxResolution = 720,
): T | null {
  if (!qualities.length || !Number.isFinite(currentResolution) || currentResolution <= 0) {
    return null;
  }
  const eff = (hint.effectiveType ?? "").toLowerCase();
  if (hint.saveData || eff === "slow-2g" || eff === "2g" || eff === "3g") {
    return null;
  }
  const dl = hint.downlink;
  const ceiling = Math.min(1080, Math.max(360, maxResolution));
  const candidates = [...qualities]
    .filter((q) => q.resolution > currentResolution && q.resolution <= ceiling)
    .sort((a, b) => a.resolution - b.resolution);
  const next = candidates[0];
  if (!next) return null;

  // Guard against upgrading into a tier heavier than the reported connection speed
  if (typeof dl === "number" && dl > 0) {
    if (next.resolution >= 1080 && dl < 6) return null;
    if (next.resolution >= 720 && dl < 3.5) return null;
    if (next.resolution >= 480 && dl < 1.8) return null;
  }
  // Avoid auto-upgrading into very heavy (> 700 MB) direct MP4s unless connection is confirmed fast
  if (
    typeof next.sizeMb === "number" &&
    next.sizeMb > 700 &&
    !(typeof dl === "number" && dl >= 8)
  ) {
    return null;
  }
  return next;
}

function detectDeviceType(): "mobile" | "tablet" | "desktop" {
  if (typeof window === "undefined") return "desktop";
  const w = window.innerWidth;
  if (w < 640) return "mobile";
  if (w < 1024) return "tablet";
  return "desktop";
}

function detectConnectionType(): "4g" | "3g" | "2g" | "slow-2g" | "unknown" {
  const eff = (readNetworkHint().effectiveType ?? "").toLowerCase();
  if (eff === "4g" || eff === "3g" || eff === "2g" || eff === "slow-2g") {
    return eff;
  }
  return "unknown";
}

function safeCurrentPath(): string {
  if (typeof window === "undefined") return "/watch";
  return window.location.pathname || "/watch";
}

function clampMs(val: number | undefined): number | undefined {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) return undefined;
  return Math.min(180_000, Math.round(val));
}

/** Sends a playback performance event asynchronously to /api/vitals without blocking playback. */
export function reportPlaybackMetric(
  input: Omit<PlaybackMetricPayload, "path" | "deviceType" | "connectionType" | "timestamp"> & {
    path?: string | undefined;
  },
): void {
  if (typeof window === "undefined") return;

  const streamFetchMs = clampMs(input.streamFetchMs);
  const playerInitMs = clampMs(input.playerInitMs);
  const timeToFirstFrameMs = clampMs(input.timeToFirstFrameMs);
  const rebufferDurationMs = clampMs(input.rebufferDurationMs);

  const event: PlaybackMetricPayload = {
    kind: input.kind,
    path: input.path ?? safeCurrentPath(),
    provider: input.provider,
    format: input.format,
    ...(streamFetchMs !== undefined ? { streamFetchMs } : {}),
    ...(playerInitMs !== undefined ? { playerInitMs } : {}),
    ...(timeToFirstFrameMs !== undefined ? { timeToFirstFrameMs } : {}),
    ...(typeof input.rebufferCount === "number" && input.rebufferCount >= 0
      ? { rebufferCount: Math.min(500, Math.round(input.rebufferCount)) }
      : {}),
    ...(rebufferDurationMs !== undefined ? { rebufferDurationMs } : {}),
    ...(typeof input.resolution === "number" && input.resolution > 0
      ? { resolution: Math.min(4320, Math.round(input.resolution)) }
      : {}),
    ...(input.errorCode ? { errorCode: input.errorCode.slice(0, 64) } : {}),
    deviceType: detectDeviceType(),
    connectionType: detectConnectionType(),
    timestamp: Date.now(),
  };

  if (import.meta.env.DEV) {
    console.info("[PlaybackPerf]", event);
  }

  const body = JSON.stringify({ playbackEvents: [event] });
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon("/api/vitals", blob)) return;
    }
    void fetch("/api/vitals", {
      method: "POST",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body,
    }).catch(() => {});
  } catch {
    // Telemetry must never interfere with video playback
  }
}
