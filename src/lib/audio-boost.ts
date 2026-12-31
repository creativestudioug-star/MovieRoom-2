import { useSyncExternalStore } from "react";

export const AUDIO_BOOST_MIN = 1;
export const AUDIO_BOOST_MAX = 3;
export const AUDIO_BOOST_DEFAULT = 1.5;

export const AUDIO_BOOST_LEVELS = [1, 1.5, 2, 2.5, 3] as const;
export type AudioBoostLevel = (typeof AUDIO_BOOST_LEVELS)[number];

const STORAGE_KEY = "ms:audio-boost";

/**
 * Origins verified to return Access-Control-Allow-Origin + Cross-Origin-Resource-Policy
 * on progressive MP4 video streams, safe for automatic Web Audio API loudness boosting.
 */
const KNOWN_CORS_MEDIA_ORIGINS = new Set<string>(["https://stream.yocinema.dpdns.org"]);

/**
 * Origins that failed a CORS `<video crossOrigin="anonymous">` load during this session.
 * Once added, we never re-enable crossOrigin for boost on that origin.
 */
const blockedCorsOrigins = new Set<string>();

type AudioBoostSnapshot = {
  boost: AudioBoostLevel;
};

const SERVER_SNAPSHOT: AudioBoostSnapshot = { boost: AUDIO_BOOST_DEFAULT };

const listeners = new Set<() => void>();
let cachedSnapshot: AudioBoostSnapshot | null = null;
let storageBound = false;

type AudioBoostGraph = {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  gain: GainNode;
  compressor: DynamicsCompressorNode;
};

const attachedGraphs = new WeakMap<HTMLVideoElement, AudioBoostGraph>();

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const win = window as Window & { webkitAudioContext?: typeof AudioContext };
  return window.AudioContext ?? win.webkitAudioContext ?? null;
}

export function normalizeAudioBoost(raw: unknown): AudioBoostLevel {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return AUDIO_BOOST_DEFAULT;
  const clamped = Math.max(AUDIO_BOOST_MIN, Math.min(AUDIO_BOOST_MAX, n));
  let nearest: AudioBoostLevel = AUDIO_BOOST_DEFAULT;
  let minDiff = Number.POSITIVE_INFINITY;
  for (const level of AUDIO_BOOST_LEVELS) {
    const diff = Math.abs(level - clamped);
    if (diff < minDiff) {
      minDiff = diff;
      nearest = level;
    }
  }
  return nearest;
}

export function readAudioBoost(): AudioBoostLevel {
  if (typeof window === "undefined") return AUDIO_BOOST_DEFAULT;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return AUDIO_BOOST_DEFAULT;
    return normalizeAudioBoost(raw);
  } catch {
    return AUDIO_BOOST_DEFAULT;
  }
}

function computeSnapshot(): AudioBoostSnapshot {
  const boost = readAudioBoost();
  if (cachedSnapshot && cachedSnapshot.boost === boost) {
    return cachedSnapshot;
  }
  cachedSnapshot = { boost };
  return cachedSnapshot;
}

function emitChange(): void {
  cachedSnapshot = null;
  computeSnapshot();
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined" && !storageBound) {
    storageBound = true;
    window.addEventListener("storage", (e) => {
      if (e.key === STORAGE_KEY) emitChange();
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

export function setAudioBoost(level: number): AudioBoostLevel {
  const next = normalizeAudioBoost(level);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
      // ignore storage errors
    }
  }
  emitChange();
  return next;
}

export function cycleAudioBoost(current?: AudioBoostLevel): AudioBoostLevel {
  const active = current ?? readAudioBoost();
  const idx = AUDIO_BOOST_LEVELS.indexOf(active);
  const next = AUDIO_BOOST_LEVELS[(idx + 1) % AUDIO_BOOST_LEVELS.length] ?? AUDIO_BOOST_DEFAULT;
  return setAudioBoost(next);
}

export function formatAudioBoostPercent(level: number): string {
  return `${Math.round(normalizeAudioBoost(level) * 100)}%`;
}

export function useAudioBoost(): {
  boost: AudioBoostLevel;
  setBoost: (level: number) => AudioBoostLevel;
  cycleBoost: () => AudioBoostLevel;
} {
  const snap = useSyncExternalStore(subscribe, computeSnapshot, () => SERVER_SNAPSHOT);
  return {
    boost: snap.boost,
    setBoost: setAudioBoost,
    cycleBoost: () => cycleAudioBoost(snap.boost),
  };
}

export function getMediaOriginKey(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("blob:") || trimmed.startsWith("data:")) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return typeof window !== "undefined" ? window.location.origin : "same-origin";
  }
  try {
    const base = typeof window !== "undefined" ? window.location.origin : "https://localhost";
    return new URL(trimmed, base).origin;
  } catch {
    return null;
  }
}

export function isCorsOriginBlocked(origin: string | null | undefined): boolean {
  return Boolean(origin && blockedCorsOrigins.has(origin));
}

export function markCorsOriginBlocked(origin: string | null | undefined): void {
  if (origin) {
    blockedCorsOrigins.add(origin);
  }
}

export function resetBlockedCorsOriginsForTests(): void {
  blockedCorsOrigins.clear();
}

/**
 * Returns true when the given media URL is same-origin, a blob/MSE URL, or hosted on a
 * CDN origin verified to send CORS headers for `<video crossOrigin="anonymous">`.
 */
export function isKnownCorsSafeMediaUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("blob:")) return true;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const currentOrigin = typeof window !== "undefined" ? window.location.origin : "";
    const parsed = new URL(trimmed, currentOrigin || "https://localhost");
    if (currentOrigin && parsed.origin === currentOrigin) return true;
    return KNOWN_CORS_MEDIA_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

function applyBoostParams(graph: AudioBoostGraph, boost: number): void {
  const safeBoost = Math.max(AUDIO_BOOST_MIN, Math.min(AUDIO_BOOST_MAX, boost));
  const now = graph.ctx.currentTime;
  graph.gain.gain.setTargetAtTime(safeBoost, now, 0.02);

  if (safeBoost > 1.01) {
    // Soft dialogue-leveling compressor/limiter: lifts quiet speech cleanly while preventing clipping
    graph.compressor.threshold.setTargetAtTime(-16, now, 0.02);
    graph.compressor.knee.setTargetAtTime(22, now, 0.02);
    graph.compressor.ratio.setTargetAtTime(6, now, 0.02);
    graph.compressor.attack.setTargetAtTime(0.004, now, 0.02);
    graph.compressor.release.setTargetAtTime(0.16, now, 0.02);
  } else {
    // Transparent unity passthrough when boost is off (100%)
    graph.compressor.threshold.setTargetAtTime(0, now, 0.02);
    graph.compressor.knee.setTargetAtTime(0, now, 0.02);
    graph.compressor.ratio.setTargetAtTime(1, now, 0.02);
  }
}

export function isWebAudioBoostAttached(video: HTMLVideoElement | null | undefined): boolean {
  return Boolean(video && attachedGraphs.has(video));
}

/**
 * Safely applies Web Audio gain + soft limiter to a CORS-safe or same-origin `<video>` element.
 * Never attaches `createMediaElementSource` while `AudioContext` is suspended (so iOS Safari
 * autoplay never becomes muted) and never attaches to cross-origin elements lacking `crossOrigin`.
 */
export async function syncVideoAudioBoost(
  video: HTMLVideoElement | null | undefined,
  boost: number,
  options: { canUseWebAudio: boolean },
): Promise<boolean> {
  if (!video) return false;

  const existing = attachedGraphs.get(video);
  if (existing) {
    applyBoostParams(existing, options.canUseWebAudio ? boost : 1);
    if (existing.ctx.state === "suspended") {
      try {
        await existing.ctx.resume();
      } catch {
        return false;
      }
    }
    return existing.ctx.state === "running";
  }

  // Never create an AudioContext/graph if boost is 100% or source cannot safely use Web Audio
  if (!options.canUseWebAudio || boost <= 1.01) {
    return false;
  }

  const Ctor = getAudioContextCtor();
  if (!Ctor) return false;

  let ctx: AudioContext | null = null;
  try {
    ctx = new Ctor();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    // Critical iOS Safari safeguard: do not hijack native audio output if context stayed suspended
    if (ctx.state !== "running") {
      void ctx.close().catch(() => {});
      return false;
    }

    // Re-check in case another concurrent call already attached a graph while awaiting resume()
    const raced = attachedGraphs.get(video);
    if (raced) {
      void ctx.close().catch(() => {});
      applyBoostParams(raced, boost);
      return true;
    }

    const source = ctx.createMediaElementSource(video);
    const gain = ctx.createGain();
    const compressor = ctx.createDynamicsCompressor();
    source.connect(gain);
    gain.connect(compressor);
    compressor.connect(ctx.destination);

    const graph: AudioBoostGraph = { ctx, source, gain, compressor };
    attachedGraphs.set(video, graph);
    applyBoostParams(graph, boost);
    return true;
  } catch {
    if (ctx && !attachedGraphs.has(video)) {
      void ctx.close().catch(() => {});
    }
    return false;
  }
}

export function disposeVideoAudioBoost(video: HTMLVideoElement | null | undefined): void {
  if (!video) return;
  const graph = attachedGraphs.get(video);
  if (!graph) return;
  attachedGraphs.delete(video);
  try {
    graph.source.disconnect();
    graph.gain.disconnect();
    graph.compressor.disconnect();
  } catch {
    // Ignore disconnect errors on torn-down nodes
  }
  void graph.ctx.close().catch(() => {});
}
