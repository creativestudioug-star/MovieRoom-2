import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  buildBunnyEmbedPlaybackUrl,
  buildCanonicalBunnyEmbedUrl,
  getBunnyServerConfig,
  isValidBunnyLibraryId,
  isValidBunnyVideoId,
} from "./bunny-stream.server";

const STATUS = [
  "created",
  "uploaded",
  "processing",
  "transcoding",
  "finished",
  "error",
  "upload-failed",
] as const;

export type BunnyStatus = {
  status: string;
  progress: number;
  durationSeconds: number;
  thumbnailUrl: string | null;
  playable: boolean;
};

export type BunnyAdminConfig = {
  defaultLibraryId: string | null;
  uploadConfigured: boolean;
  cdnHostnameConfigured: boolean;
  tokenAuthEnabled: boolean;
};

export type BunnyTestResult = {
  ok: boolean;
  playable: boolean;
  status: string;
  progress: number;
  durationSeconds: number;
  availableResolutions: string[];
  captionsCount: number;
  thumbnailUrl: string | null;
  embedPreviewUrl: string;
  canonicalUrl: string;
  tokenSigned: boolean;
  message: string;
};

const libraryIdSchema = z
  .string()
  .trim()
  .refine((v) => isValidBunnyLibraryId(v), "Bunny Library ID must be numeric (e.g. 123456)");

const videoIdSchema = z
  .string()
  .trim()
  .refine((v) => isValidBunnyVideoId(v), "Invalid Bunny Video ID format");

function requireUploadCfg() {
  const { defaultLibraryId, apiKey, cdnHostname } = getBunnyServerConfig();
  if (!defaultLibraryId || !apiKey) {
    throw new Error("Bunny Stream library ID and API key are not configured on the server");
  }
  return { libraryId: defaultLibraryId, apiKey, cdn: cdnHostname };
}

type AdminCheckContext = {
  userId: string;
  claims?: { email?: unknown; aal?: unknown; amr?: unknown };
};

async function assertAdmin(ctx: AdminCheckContext) {
  const { requireAdminAccess } = await import("./admin-auth.server");
  return requireAdminAccess(ctx);
}

async function sha256(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Admin: inspect non-secret Bunny Stream configuration status (never returns API or token keys). */
export const getBunnyAdminConfig = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<BunnyAdminConfig> => {
    await assertAdmin(context);
    const cfg = getBunnyServerConfig();
    return {
      defaultLibraryId: cfg.defaultLibraryId,
      uploadConfigured: Boolean(cfg.defaultLibraryId && cfg.apiKey),
      cdnHostnameConfigured: Boolean(cfg.cdnHostname),
      tokenAuthEnabled: Boolean(cfg.tokenAuthKey),
    };
  });

/** Admin: create a Bunny video and return a short-lived signed TUS upload authorisation (API key never leaves the server). */
export const createBunnyUpload = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({
        title: z.string().min(1).max(200),
        libraryId: libraryIdSchema.optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context);
    const { libraryId: defaultLib, apiKey } = requireUploadCfg();
    const targetLibraryId = data.libraryId ?? defaultLib;
    const res = await fetch(`https://video.bunnycdn.com/library/${targetLibraryId}/videos`, {
      method: "POST",
      headers: {
        AccessKey: apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ title: data.title }),
    });
    if (!res.ok) {
      const body = await res.text();
      console.error(`Bunny create failed [${res.status}]: ${body}`);
      throw new Error(`Bunny Stream rejected the request [${res.status}]`);
    }
    const v = (await res.json()) as { guid: string };
    const expires = Math.floor(Date.now() / 1000) + 60 * 60 * 6;
    const signature = await sha256(`${targetLibraryId}${apiKey}${expires}${v.guid}`);
    return {
      videoId: v.guid,
      libraryId: targetLibraryId,
      expires,
      signature,
      endpoint: "https://video.bunnycdn.com/tusupload",
    };
  });

/** Admin: read processing status, duration and thumbnail of a Bunny video. */
export const getBunnyStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({
        videoId: videoIdSchema,
        libraryId: libraryIdSchema.optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }): Promise<BunnyStatus> => {
    await assertAdmin(context);
    const { libraryId: defaultLib, apiKey, cdn } = requireUploadCfg();
    const targetLibraryId = data.libraryId ?? defaultLib;
    const res = await fetch(
      `https://video.bunnycdn.com/library/${targetLibraryId}/videos/${encodeURIComponent(data.videoId)}`,
      {
        headers: { AccessKey: apiKey, Accept: "application/json" },
      },
    );
    if (!res.ok) throw new Error(`Bunny Stream status failed [${res.status}]`);
    const v = (await res.json()) as {
      status: number;
      encodeProgress: number;
      length: number;
      thumbnailFileName?: string;
      availableResolutions?: string;
    };
    const status = STATUS[v.status] ?? "unknown";
    return {
      status,
      progress: v.encodeProgress ?? 0,
      durationSeconds: v.length ?? 0,
      thumbnailUrl:
        v.thumbnailFileName && v.status >= 3 && cdn
          ? `https://${cdn}/${data.videoId}/${v.thumbnailFileName}`
          : null,
      playable: v.status === 4 || (v.status === 3 && !!v.availableResolutions),
    };
  });

/**
 * Admin: verify that a Bunny Stream Library ID + Video ID is reachable and ready for playback.
 * Uses Bunny Stream API when credentials are configured, and also verifies the official
 * `https://player.mediadelivery.net/embed/{libraryId}/{videoId}` endpoint (signed when token auth is enabled).
 */
export const testBunnyVideo = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({
        libraryId: libraryIdSchema,
        videoId: videoIdSchema,
      })
      .parse(d),
  )
  .handler(async ({ data, context }): Promise<BunnyTestResult> => {
    await assertAdmin(context);
    const cfg = getBunnyServerConfig();
    const canonicalUrl = buildCanonicalBunnyEmbedUrl(data.libraryId, data.videoId);
    const expires = Math.floor(Date.now() / 1000) + 60 * 15;
    const embedPreviewUrl = buildBunnyEmbedPlaybackUrl({
      libraryId: data.libraryId,
      videoId: data.videoId,
      tokenAuthKey: cfg.tokenAuthKey,
      expiresUnixSec: expires,
      autoplay: false,
      preload: true,
      responsive: true,
    });
    const tokenSigned = Boolean(cfg.tokenAuthKey);

    let apiChecked = false;
    let apiStatus = "unknown";
    let progress = 0;
    let durationSeconds = 0;
    let availableResolutions: string[] = [];
    let captionsCount = 0;
    let thumbnailUrl: string | null = null;
    let apiPlayable = false;

    if (cfg.apiKey && (!cfg.defaultLibraryId || cfg.defaultLibraryId === data.libraryId)) {
      try {
        const apiRes = await fetch(
          `https://video.bunnycdn.com/library/${data.libraryId}/videos/${encodeURIComponent(data.videoId)}`,
          {
            headers: { AccessKey: cfg.apiKey, Accept: "application/json" },
            signal: AbortSignal.timeout(8000),
          },
        );
        if (apiRes.ok) {
          apiChecked = true;
          const v = (await apiRes.json()) as {
            status?: number;
            encodeProgress?: number;
            length?: number;
            thumbnailFileName?: string;
            availableResolutions?: string;
            captions?: Array<{ srclang?: string; label?: string }>;
          };
          apiStatus = typeof v.status === "number" ? (STATUS[v.status] ?? "unknown") : "unknown";
          progress = v.encodeProgress ?? 0;
          durationSeconds = v.length ?? 0;
          availableResolutions = (v.availableResolutions ?? "")
            .split(",")
            .map((r) => r.trim())
            .filter(Boolean);
          captionsCount = Array.isArray(v.captions) ? v.captions.length : 0;
          thumbnailUrl =
            v.thumbnailFileName && (v.status ?? 0) >= 3 && cfg.cdnHostname
              ? `https://${cfg.cdnHostname}/${data.videoId}/${v.thumbnailFileName}`
              : null;
          apiPlayable = v.status === 4 || (v.status === 3 && availableResolutions.length > 0);
        } else if (apiRes.status === 404) {
          return {
            ok: false,
            playable: false,
            status: "not-found",
            progress: 0,
            durationSeconds: 0,
            availableResolutions: [],
            captionsCount: 0,
            thumbnailUrl: null,
            embedPreviewUrl,
            canonicalUrl,
            tokenSigned,
            message: "Video ID was not found in this Bunny Stream library.",
          };
        }
      } catch {
        // Fall through to embed endpoint availability check
      }
    }

    // Verify official Bunny Media Player embed endpoint directly
    let embedHttpStatus = 0;
    try {
      let probe = await fetch(embedPreviewUrl, {
        method: "HEAD",
        redirect: "follow",
        signal: AbortSignal.timeout(8000),
      });
      if (probe.status === 405 || probe.status === 501) {
        await probe.body?.cancel().catch(() => {});
        probe = await fetch(embedPreviewUrl, {
          method: "GET",
          redirect: "follow",
          signal: AbortSignal.timeout(8000),
        });
      }
      embedHttpStatus = probe.status;
      await probe.body?.cancel().catch(() => {});
    } catch {
      return {
        ok: false,
        playable: apiPlayable,
        status: apiChecked ? apiStatus : "unreachable",
        progress,
        durationSeconds,
        availableResolutions,
        captionsCount,
        thumbnailUrl,
        embedPreviewUrl,
        canonicalUrl,
        tokenSigned,
        message: "Could not reach player.mediadelivery.net. Check network connectivity and try again.",
      };
    }

    if (embedHttpStatus === 403) {
      return {
        ok: false,
        playable: false,
        status: "token-required",
        progress,
        durationSeconds,
        availableResolutions,
        captionsCount,
        thumbnailUrl,
        embedPreviewUrl,
        canonicalUrl,
        tokenSigned,
        message: tokenSigned
          ? "Bunny rejected the embed token (403). Verify BUNNY_STREAM_TOKEN_AUTH_KEY matches your Bunny library."
          : "Bunny returned 403 Forbidden. Enable BUNNY_STREAM_TOKEN_AUTH_KEY in server secrets if Embed Token Authentication is enabled on this library.",
      };
    }

    if (embedHttpStatus === 404) {
      return {
        ok: false,
        playable: false,
        status: "not-found",
        progress: 0,
        durationSeconds: 0,
        availableResolutions: [],
        captionsCount: 0,
        thumbnailUrl: null,
        embedPreviewUrl,
        canonicalUrl,
        tokenSigned,
        message: "Bunny Media Player returned 404. Double-check the Library ID and Video ID.",
      };
    }

    const embedReachable = embedHttpStatus >= 200 && embedHttpStatus < 400;
    const playable = apiChecked ? apiPlayable && embedReachable : embedReachable;
    const statusLabel = apiChecked ? apiStatus : embedReachable ? "ready" : `http-${embedHttpStatus}`;
    const message = playable
      ? apiChecked
        ? `Ready on Bunny Stream (${availableResolutions.length ? availableResolutions.join(", ") : "adaptive HLS"}${tokenSigned ? ", token-signed" : ""}).`
        : `Bunny Media Player embed verified (HTTP ${embedHttpStatus}${tokenSigned ? ", token-signed" : ""}).`
      : apiChecked && !apiPlayable
        ? `Video is currently ${apiStatus} (${progress}% encoded) on Bunny Stream.`
        : `Bunny Media Player responded with HTTP ${embedHttpStatus}.`;

    return {
      ok: embedReachable,
      playable,
      status: statusLabel,
      progress,
      durationSeconds,
      availableResolutions,
      captionsCount,
      thumbnailUrl,
      embedPreviewUrl,
      canonicalUrl,
      tokenSigned,
      message,
    };
  });

/** Admin: generate a short-lived Bunny Media Player embed URL for inline video preview. */
export const getAdminBunnyPreviewUrl = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({
        libraryId: libraryIdSchema,
        videoId: videoIdSchema,
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context);
    const cfg = getBunnyServerConfig();
    const canonicalUrl = buildCanonicalBunnyEmbedUrl(data.libraryId, data.videoId);
    const expires = Math.floor(Date.now() / 1000) + 60 * 15;
    const embedUrl = buildBunnyEmbedPlaybackUrl({
      libraryId: data.libraryId,
      videoId: data.videoId,
      tokenAuthKey: cfg.tokenAuthKey,
      expiresUnixSec: expires,
      autoplay: false,
      preload: true,
      responsive: true,
    });
    return {
      embedUrl,
      canonicalUrl,
      tokenSigned: Boolean(cfg.tokenAuthKey),
    };
  });

/** Admin: ask Bunny to download a video from a public URL into the library (server-side, no browser upload). */
export const bunnyFetchFromUrl = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({
        title: z.string().min(1).max(200),
        url: z.string().url().max(2000),
        libraryId: libraryIdSchema.optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    await assertAdmin(context);
    const parsedUrl = new URL(data.url);
    const host = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const isPrivate =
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
      /^f[cd][0-9a-f]{2}:/i.test(host) ||
      /^fe80:/i.test(host);
    if ((parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") || isPrivate) {
      throw new Error("Only public http:// or https:// video URLs are allowed.");
    }
    const { libraryId: defaultLib, apiKey } = requireUploadCfg();
    const targetLibraryId = data.libraryId ?? defaultLib;
    const res = await fetch(`https://video.bunnycdn.com/library/${targetLibraryId}/videos/fetch`, {
      method: "POST",
      headers: {
        AccessKey: apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ url: data.url, title: data.title }),
    });
    const body = await res.text();
    if (!res.ok) {
      console.error(`Bunny fetch failed [${res.status}]: ${body}`);
      throw new Error(`Bunny Stream couldn't fetch that link [${res.status}]`);
    }
    let id: string | undefined;
    try {
      const j = JSON.parse(body);
      id = j.id ?? j.guid ?? j.videoId;
    } catch {
      /* ignore */
    }
    if (!id) {
      console.error(`Bunny fetch returned no id: ${body}`);
      throw new Error("Bunny Stream accepted the link but returned no video ID");
    }
    return { videoId: id as string, libraryId: targetLibraryId };
  });
