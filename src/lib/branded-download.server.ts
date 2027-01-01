// Server-only FFmpeg download branding helper.
// Burns the MovieStream logo badge onto the top-right corner of downloaded MP4 videos
// (matching VideoBrandOverlay's exact coverage over the MunoWatch watermark) and streams
// fragmented MP4 bytes directly to the browser download manager without buffering on disk.
// Automatically disables itself on serverless/edge runtimes (Cloudflare Workers, Vercel)
// where FFmpeg is unavailable so downloads safely fall back to direct streaming.
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";

export const BRANDED_LOGO_FILENAME = "MovieStream_Watch_Stream_Enjoy_Logo_cadd16dd.png";

const MAX_CONCURRENT_BRANDED_TRANSCODES = 2;
const FIRST_CHUNK_TIMEOUT_MS = 15_000;

let activeBrandedTranscodes = 0;
let cachedFfmpegAvailable: boolean | null = null;
let cachedLogoPath: string | null | undefined;

export function resolveBrandedLogoPath(): string | null {
  if (cachedLogoPath !== undefined) return cachedLogoPath;
  try {
    const cwd = typeof process !== "undefined" && typeof process.cwd === "function" ? process.cwd() : "";
    const candidates = [
      path.resolve(cwd, "public/assets/aistudio", BRANDED_LOGO_FILENAME),
      path.resolve(cwd, "dist/client/assets/aistudio", BRANDED_LOGO_FILENAME),
      path.resolve(cwd, ".vercel/output/static/assets/aistudio", BRANDED_LOGO_FILENAME),
      path.resolve(cwd, "assets/aistudio", BRANDED_LOGO_FILENAME),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        cachedLogoPath = candidate;
        return candidate;
      }
    }
  } catch {
    // Edge runtimes without filesystem access
  }
  cachedLogoPath = null;
  return null;
}

export function isFfmpegBinaryAvailable(): boolean {
  if (cachedFfmpegAvailable !== null) return cachedFfmpegAvailable;
  try {
    const res = spawnSync("ffmpeg", ["-version"], {
      stdio: "ignore",
      timeout: 3_000,
    });
    cachedFfmpegAvailable = res.status === 0;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

export function canRunBrandedDownloadTranscode(): boolean {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    return false;
  }
  if (typeof process === "undefined" || !process.versions?.node) {
    return false;
  }
  if (
    process.env["VERCEL"] === "1" ||
    Boolean(process.env["VITEST"]) ||
    process.env["DISABLE_BRANDED_DOWNLOADS"] === "1"
  ) {
    return false;
  }
  return Boolean(resolveBrandedLogoPath()) && isFfmpegBinaryAvailable();
}

/**
 * Resolution-independent FFmpeg filtergraph that places the opaque white MovieStream badge
 * over the top-right MunoWatch watermark across 2.39:1, 16:9, and 4:3 videos.
 */
export function buildBrandedOverlayFilter(): string {
  return [
    "[1:v]format=rgba,crop=2172:460:0:132[logo]",
    "color=white:s=2240x520,format=rgba[bg]",
    "[bg][logo]overlay=(W-w)/2:(H-h)/2:shortest=1[whitebadge]",
    "[whitebadge][0:v]scale2ref=w=main_w*0.168:h=max(main_w*0.168/4.3\\,main_h*0.056)[badge][vid]",
    "[vid][badge]overlay=x=W-w-max(2\\,W*0.002):y=max(H*0.02\\,H*0.088-h/2):eof_action=repeat[outv]",
  ].join(";");
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.startsWith("169.254.") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/i.test(host) ||
    /^fe80:/i.test(host)
  );
}

function isValidHttpSourceUrl(raw: string): boolean {
  if (!raw || /[\r\n\0]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (isPrivateOrLocalHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function formatFfmpegHeaders(extraHeaders?: Record<string, string>): string {
  const lines: string[] = ["Referer: "];
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (!k || !v) continue;
      if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) continue;
      if (k.toLowerCase() === "referer") continue;
      lines.push(`${k}: ${v}`);
    }
  }
  return `${lines.join("\r\n")}\r\n`;
}

export function buildBrandedFfmpegArgs(params: {
  sourceUrl: string;
  logoPath: string;
  extraHeaders?: Record<string, string>;
}): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-protocol_whitelist",
    "http,https,tcp,tls,crypto",
    "-reconnect",
    "1",
    "-reconnect_streamed",
    "1",
    "-reconnect_delay_max",
    "5",
    "-rw_timeout",
    "20000000",
    "-headers",
    formatFfmpegHeaders(params.extraHeaders),
    "-i",
    params.sourceUrl,
    "-protocol_whitelist",
    "file",
    "-i",
    params.logoPath,
    "-filter_complex",
    buildBrandedOverlayFilter(),
    "-map",
    "[outv]",
    "-map",
    "0:a?",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "copy",
    "-movflags",
    "frag_keyframe+empty_moov+default_base_moof",
    "-f",
    "mp4",
    "pipe:1",
  ];
}

export type BrandedDownloadStreamResult =
  | { ok: true; stream: ReadableStream<Uint8Array> }
  | { ok: false; reason: string };

/**
 * Spawns FFmpeg safely (no shell) to burn the MovieStream badge into the downloaded video and
 * waits for the first non-empty MP4 output chunk before returning a Web ReadableStream so
 * callers can fall back cleanly if FFmpeg fails to open the upstream media.
 */
export async function createBrandedDownloadStream(params: {
  sourceUrl: string;
  extraHeaders?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<BrandedDownloadStreamResult> {
  if (!isValidHttpSourceUrl(params.sourceUrl)) {
    return { ok: false, reason: "invalid_source_url" };
  }
  const logoPath = resolveBrandedLogoPath();
  if (!logoPath) {
    return { ok: false, reason: "logo_missing" };
  }
  if (params.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }
  if (activeBrandedTranscodes >= MAX_CONCURRENT_BRANDED_TRANSCODES) {
    return { ok: false, reason: "transcode_busy" };
  }

  activeBrandedTranscodes++;
  let slotReleased = false;
  const releaseSlot = () => {
    if (!slotReleased) {
      slotReleased = true;
      activeBrandedTranscodes = Math.max(0, activeBrandedTranscodes - 1);
    }
  };

  let proc: ChildProcessByStdio<null, Readable, Readable>;
  try {
    proc = spawn(
      "ffmpeg",
      buildBrandedFfmpegArgs({
        sourceUrl: params.sourceUrl,
        logoPath,
        extraHeaders: params.extraHeaders,
      }),
      {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (err) {
    releaseSlot();
    return {
      ok: false,
      reason: err instanceof Error ? err.message : "ffmpeg_spawn_failed",
    };
  }

  let killed = false;
  const killProc = () => {
    if (killed) return;
    killed = true;
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    const forceTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 1500);
    if (typeof forceTimer.unref === "function") forceTimer.unref();
  };

  let stderrTail = "";
  proc.stderr.on("data", (chunk: Buffer) => {
    if (stderrTail.length < 1024) {
      stderrTail += chunk.toString("utf8").slice(0, 1024 - stderrTail.length);
    }
  });

  const onAbort = () => {
    killProc();
  };
  params.signal?.addEventListener("abort", onAbort, { once: true });

  // Wait for the first non-empty MP4 output chunk before committing HTTP 200 headers
  const initialOutcome = await new Promise<
    { ok: true; firstChunk: Buffer } | { ok: false; reason: string }
  >((resolve) => {
    let settled = false;
    const finish = (res: { ok: true; firstChunk: Buffer } | { ok: false; reason: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      proc.stdout.off("data", onFirstData);
      proc.off("error", onProcError);
      proc.off("close", onProcClose);
      resolve(res);
    };

    const startupTimer = setTimeout(() => {
      killProc();
      finish({ ok: false, reason: "ffmpeg_startup_timeout" });
    }, FIRST_CHUNK_TIMEOUT_MS);

    const onFirstData = (chunk: Buffer) => {
      if (!chunk || chunk.length === 0) return;
      proc.stdout.pause();
      finish({ ok: true, firstChunk: chunk });
    };

    const onProcError = (err: Error) => {
      finish({ ok: false, reason: err.message || "ffmpeg_process_error" });
    };

    const onProcClose = (code: number | null) => {
      finish({
        ok: false,
        reason: stderrTail.trim() || `ffmpeg_exited_${code ?? "unknown"}`,
      });
    };

    proc.stdout.on("data", onFirstData);
    proc.once("error", onProcError);
    proc.once("close", onProcClose);
  });

  if (!initialOutcome.ok) {
    params.signal?.removeEventListener("abort", onAbort);
    killProc();
    releaseSlot();
    return initialOutcome;
  }

  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(initialOutcome.firstChunk));

      const cleanup = () => {
        params.signal?.removeEventListener("abort", onAbort);
        releaseSlot();
      };

      proc.stdout.on("data", (chunk: Buffer) => {
        if (closed || !chunk || chunk.length === 0) return;
        try {
          controller.enqueue(new Uint8Array(chunk));
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            proc.stdout.pause();
          }
        } catch {
          closed = true;
          killProc();
          cleanup();
        }
      });

      proc.stdout.once("end", () => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore already closed
          }
        }
        cleanup();
      });

      proc.once("error", (err) => {
        if (!closed) {
          closed = true;
          try {
            controller.error(err);
          } catch {
            // ignore
          }
        }
        cleanup();
      });

      proc.once("close", () => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
        cleanup();
      });

      if (controller.desiredSize === null || controller.desiredSize > 0) {
        proc.stdout.resume();
      }
    },
    pull() {
      if (!closed) {
        proc.stdout.resume();
      }
    },
    cancel() {
      closed = true;
      params.signal?.removeEventListener("abort", onAbort);
      killProc();
      releaseSlot();
    },
  });

  return { ok: true, stream };
}
