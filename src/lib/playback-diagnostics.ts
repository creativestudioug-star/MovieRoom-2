export type PlaybackDiagnosticStage =
  | "stream_api_start"
  | "stream_api_resolved"
  | "stream_api_error"
  | "source_attached"
  | "loadstart"
  | "loadedmetadata"
  | "loadeddata"
  | "canplay"
  | "canplaythrough"
  | "play_attempt"
  | "play_resolved"
  | "play_rejected"
  | "autoplay_blocked"
  | "playing"
  | "pause"
  | "waiting"
  | "stalled"
  | "suspend"
  | "emptied"
  | "seeked"
  | "media_error"
  | "first_frame_watchdog"
  | "failover"
  | "source_refresh"
  | "playback_failed";

export interface PlaybackDiagnosticEvent {
  ts: string;
  elapsedMs?: number;
  stage: PlaybackDiagnosticStage;
  title?: string;
  sourceKind?: "direct-cdn" | "api-proxy" | "hls" | "other";
  sourceHost?: string;
  readyState?: number;
  networkState?: number;
  paused?: boolean;
  muted?: boolean;
  currentTime?: number;
  duration?: number;
  bufferedEnd?: number;
  errorCode?: number;
  errorMessage?: string;
  detail?: Record<string, unknown>;
}

const MAX_LOG_ENTRIES = 120;

declare global {
  interface Window {
    __moviestreamPlaybackLog?: PlaybackDiagnosticEvent[];
  }
}

export function classifyPlaybackSource(src?: string | null): {
  sourceKind: PlaybackDiagnosticEvent["sourceKind"];
  sourceHost?: string;
} {
  if (!src) return { sourceKind: "other" };
  const trimmed = src.trim();
  if (trimmed.startsWith("/api/")) {
    const pathname = trimmed.split("?")[0] || "/api/";
    return { sourceKind: "api-proxy", sourceHost: pathname };
  }
  try {
    const u = new URL(trimmed, typeof window !== "undefined" ? window.location.origin : "https://moviestream.local");
    const isHls = /\.m3u8($|\?)/i.test(u.pathname);
    return {
      sourceKind: isHls ? "hls" : u.pathname.startsWith("/api/") ? "api-proxy" : "direct-cdn",
      sourceHost: u.host || u.pathname,
    };
  } catch {
    return { sourceKind: "other" };
  }
}

export function snapshotVideoElementState(
  v?: HTMLVideoElement | null,
): Pick<
  PlaybackDiagnosticEvent,
  | "readyState"
  | "networkState"
  | "paused"
  | "muted"
  | "currentTime"
  | "duration"
  | "bufferedEnd"
  | "errorCode"
  | "errorMessage"
> {
  if (!v) return {};
  let bufferedEnd: number | undefined;
  try {
    if (v.buffered && v.buffered.length > 0) {
      bufferedEnd = Number(v.buffered.end(v.buffered.length - 1).toFixed(2));
    }
  } catch {
    // ignore buffered access errors
  }
  const duration = Number.isFinite(v.duration) && v.duration > 0 ? Number(v.duration.toFixed(2)) : undefined;
  const currentTime = Number.isFinite(v.currentTime) ? Number(v.currentTime.toFixed(2)) : undefined;
  return {
    readyState: v.readyState,
    networkState: v.networkState,
    paused: v.paused,
    muted: v.muted,
    currentTime,
    duration,
    bufferedEnd,
    ...(v.error
      ? {
          errorCode: v.error.code,
          errorMessage: v.error.message || undefined,
        }
      : {}),
  };
}

export function logPlaybackStage(params: {
  stage: PlaybackDiagnosticStage;
  title?: string;
  src?: string | null;
  video?: HTMLVideoElement | null;
  startedAtPerf?: number;
  elapsedMs?: number;
  level?: "info" | "warn" | "error";
  detail?: Record<string, unknown>;
}): PlaybackDiagnosticEvent {
  const nowPerf = typeof performance !== "undefined" ? performance.now() : Date.now();
  const elapsedMs =
    typeof params.elapsedMs === "number"
      ? Math.max(0, Math.round(params.elapsedMs))
      : typeof params.startedAtPerf === "number" && params.startedAtPerf > 0
        ? Math.max(0, Math.round(nowPerf - params.startedAtPerf))
        : undefined;

  const { sourceKind, sourceHost } = params.src
    ? classifyPlaybackSource(params.src)
    : { sourceKind: undefined, sourceHost: undefined };

  const entry: PlaybackDiagnosticEvent = {
    ts: new Date().toISOString(),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    stage: params.stage,
    ...(params.title ? { title: params.title } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(sourceHost ? { sourceHost } : {}),
    ...snapshotVideoElementState(params.video),
    ...(params.detail ? { detail: params.detail } : {}),
  };

  if (typeof window !== "undefined") {
    const buf = (window.__moviestreamPlaybackLog ??= []);
    buf.push(entry);
    if (buf.length > MAX_LOG_ENTRIES) {
      buf.splice(0, buf.length - MAX_LOG_ENTRIES);
    }
  }

  const level =
    params.level ??
    (params.stage === "media_error" ||
    params.stage === "stream_api_error" ||
    params.stage === "playback_failed" ||
    params.stage === "first_frame_watchdog" ||
    params.stage === "autoplay_blocked" ||
    params.stage === "play_rejected" ||
    params.stage === "stalled"
      ? "warn"
      : "info");

  const label = `[MovieStream Playback] ${entry.stage}${elapsedMs !== undefined ? ` (+${elapsedMs}ms)` : ""}`;
  if (level === "error") {
    console.error(label, entry);
  } else if (level === "warn") {
    console.warn(label, entry);
  } else {
    console.info(label, entry);
  }

  return entry;
}

export function getPlaybackDiagnosticLog(): PlaybackDiagnosticEvent[] {
  if (typeof window === "undefined") return [];
  return [...(window.__moviestreamPlaybackLog ?? [])];
}
