// Server-only download authorization, ticket signing, and full-file streaming handler.
// SECURITY: Always re-verifies active premium access on the server and never exposes provider API keys.
import crypto from "node:crypto";
import { verifyActiveSubscription } from "./access.server";
import { getServerEnv } from "./env.server";
import { isAbortError } from "./error-capture";
import {
  buildDownloadUrl,
  buildEpisodeDownloadUrl,
  buildEpisodePlayUrl,
  buildPlayUrl,
  extractSafePreconnectOrigin,
  fetchYocinemaAsset,
  getYocinemaApiKeyForServer,
  PLAY_URL_CACHE_TTLS,
  yocinemaConfigured,
} from "./yocinema.server";

type Admin = (typeof import("@/integrations/supabase/client.server"))["supabaseAdmin"];

export type DownloadTarget = { movieId: string } | { episodeId: string };
export type YocinemaAudioType = "translated" | "original";
export type YocinemaDownloadEndpoint = "download" | "play";

export type DownloadTicketPayload = {
  userId: string;
  movieId?: string;
  episodeId?: string;
  axisDetailPath?: string;
  axisType?: "movie" | "tv";
  axisSeason?: number;
  axisEpisode?: number;
  axisResolution?: number;
  filename: string;
  audioType?: YocinemaAudioType;
  endpoint?: YocinemaDownloadEndpoint;
  munowatchId?: string;
  munowatchSeriesCode?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  exp: number;
};

export type ResolvedDownloadSource =
  | {
      ok: true;
      provider: "yocinema" | "munowatch" | "storage" | "bunny" | "direct";
      filename: string;
      sizeBytes: number | null;
      /** For YOCINEMA this is the authoritative API endpoint (/download.mp4?type=...) */
      upstreamUrl: string;
      yocinemaAudioType?: YocinemaAudioType;
      yocinemaEndpoint?: YocinemaDownloadEndpoint;
      munowatchId?: string;
      munowatchSeriesCode?: string;
      seasonNumber?: number;
      episodeNumber?: number;
      requiresYocinemaKey: boolean;
      contentType: string;
    }
  | {
      ok: false;
      reason: "premium-required" | "not-available" | "source-unavailable";
      message?: string;
    };

const globalDownloadSecret = globalThis as unknown as {
  __msEphemeralDownloadSecret?: string;
};

function getDownloadTicketBaseSecret(): string {
  // Derive deterministically from server-only env secrets so tickets signed by one
  // route/serverless worker always verify cleanly in `/api/download`.
  const configured =
    getServerEnv("SUPABASE_SERVICE_ROLE_KEY") ||
    getServerEnv("YOCINEMA_API_KEY") ||
    getServerEnv("MUNOWATCH_API_KEY");
  if (configured) return configured;

  if (!globalDownloadSecret.__msEphemeralDownloadSecret) {
    globalDownloadSecret.__msEphemeralDownloadSecret = crypto.randomBytes(32).toString("hex");
  }
  return globalDownloadSecret.__msEphemeralDownloadSecret;
}

function getDownloadTicketSecret(): Buffer {
  return crypto
    .createHmac("sha256", getDownloadTicketBaseSecret())
    .update("moviestream:download-ticket:v1")
    .digest();
}

export function signDownloadTicket(payload: DownloadTicketPayload): string {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getDownloadTicketSecret())
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

export function verifyDownloadTicket(ticket: string): DownloadTicketPayload | null {
  const parts = ticket.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  if (!data || !sig) return null;
  const expected = crypto
    .createHmac("sha256", getDownloadTicketSecret())
    .update(data)
    .digest("base64url");
  try {
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as DownloadTicketPayload;
    if (
      !parsed?.userId ||
      (!parsed.movieId && !parsed.episodeId && !parsed.axisDetailPath) ||
      !parsed.exp ||
      parsed.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function sanitizeDownloadFilename(raw?: string | null, fallback = "moviestream-video"): string {
  const cleaned = (raw ?? "")
    .replace(/[\r\n\t\0]/g, " ")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const base = cleaned || fallback;
  return /\.(mp4|mkv|webm|mov)$/i.test(base) ? base : `${base}.mp4`;
}

export function buildContentDisposition(filename: string): string {
  const safeAscii = filename.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "'");
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function parseTotalBytesFromHeaders(headers: Headers): number | null {
  const range = headers.get("content-range");
  if (range) {
    const m = /\/(\d+)\s*$/i.exec(range);
    if (m?.[1]) {
      const total = Number(m[1]);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  const len = Number(headers.get("content-length") ?? "0");
  if (Number.isFinite(len) && len > 0) return len;
  return null;
}

function isHlsPlaylistUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return /\.m3u8(?:$|\?)/i.test(url.trim());
}

function isVideoLikeContentType(contentType: string | null): boolean {
  if (!contentType) return true;
  const ct = contentType.toLowerCase();
  if (
    ct.includes("application/json") ||
    ct.includes("application/xml") ||
    ct.includes("text/xml") ||
    ct.includes("text/html") ||
    ct.includes("text/plain") ||
    ct.includes("text/vtt") ||
    ct.includes("mpegurl") ||
    ct.includes("dash+xml")
  ) {
    return false;
  }
  return true;
}

function resolveDownloadContentType(upstreamCt: string | null): string {
  const normalized = (upstreamCt ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (
    !normalized ||
    normalized === "application/octet-stream" ||
    normalized === "binary/octet-stream" ||
    normalized === "video/mp4" ||
    normalized.startsWith("application/")
  ) {
    return "video/mp4";
  }
  return normalized;
}

function buildYocinemaCandidateUrl(
  yocinemaId: string,
  season: number | null,
  episode: number | null,
  audioType: YocinemaAudioType,
  endpoint: YocinemaDownloadEndpoint,
): string {
  const isEpisode = season != null && episode != null;
  if (endpoint === "download") {
    return isEpisode
      ? buildEpisodeDownloadUrl(yocinemaId, season!, episode!, audioType)
      : buildDownloadUrl(yocinemaId, audioType);
  }
  return isEpisode
    ? buildEpisodePlayUrl(yocinemaId, season!, episode!, audioType)
    : buildPlayUrl(yocinemaId, audioType);
}

const DOWNLOAD_REDIRECT_CACHE_PREFIX = "dl:v1:";

export function isSafePublicDownloadRedirectUrl(rawUrl: string | null | undefined): boolean {
  return Boolean(rawUrl && extractSafePreconnectOrigin(rawUrl));
}

/**
 * Resolves and caches a YOCINEMA Hop-1 download redirect (`302`/`307` -> Cloudflare CDN edge)
 * without reading any video body. Strips `X-API-Key` before returning the edge CDN URL so
 * clients (browsers, Range resumers, Android WorkManager) can download and resume directly
 * from the edge POP without round-tripping through our app server.
 */
export async function resolveYocinemaDownloadRedirect(
  candidateUrl: string,
  options: { forceRefresh?: boolean | undefined; signal?: AbortSignal | undefined } = {},
): Promise<string | null> {
  const { playUrlCache } = await import("./cache.server");
  const key = `${DOWNLOAD_REDIRECT_CACHE_PREFIX}${candidateUrl}`;
  if (options.forceRefresh) {
    playUrlCache.invalidate(key);
  }

  const resolved = await playUrlCache.getOrLoad<string | null>(
    key,
    async () => {
      const apiKey = getYocinemaApiKeyForServer();
      const headers: Record<string, string> = { Range: "bytes=0-0" };
      if (apiKey) headers["X-API-Key"] = apiKey;

      const timeoutSignal = AbortSignal.timeout(10_000);
      const combinedSignal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;

      const first = await fetch(candidateUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: combinedSignal,
      });

      if (first.status >= 300 && first.status < 400) {
        const loc = first.headers.get("location");
        await first.body?.cancel().catch(() => {});
        if (!loc) return null;
        const resolvedUrl = new URL(loc, candidateUrl).toString();
        return isSafePublicDownloadRedirectUrl(resolvedUrl) ? resolvedUrl : null;
      }

      await first.body?.cancel().catch(() => {});
      return null;
    },
    {
      ttlMs: PLAY_URL_CACHE_TTLS.freshMs,
      staleTtlMs: PLAY_URL_CACHE_TTLS.staleMs,
      estimateBytes: (val) => (typeof val === "string" ? val.length * 2 + 64 : 64),
    },
  );

  if (!resolved) {
    playUrlCache.invalidate(key);
  }
  return resolved;
}

export async function invalidateYocinemaDownloadRedirect(candidateUrl: string): Promise<void> {
  const { playUrlCache } = await import("./cache.server");
  playUrlCache.invalidate(`${DOWNLOAD_REDIRECT_CACHE_PREFIX}${candidateUrl}`);
}

/**
 * Probes a YOCINEMA download/play URL without downloading the body, verifying that
 * the full video file is available and reading its full byte length.
 */
async function probeYocinemaCandidate(
  candidateUrl: string,
  signal?: AbortSignal,
): Promise<{
  ok: boolean;
  sizeBytes: number | null;
  contentType: string;
}> {
  const timeoutSignal = AbortSignal.timeout(8000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const apiKey = getYocinemaApiKeyForServer();

  // Hop 1: Hit YOCINEMA API with X-API-Key (redirect: manual so key is stripped before CDN hop).
  const headers: Record<string, string> = {};
  if (apiKey) headers["X-API-Key"] = apiKey;

  const first = await fetch(candidateUrl, {
    headers,
    redirect: "manual",
    signal: combinedSignal,
  });

  if (first.status >= 300 && first.status < 400) {
    const loc = first.headers.get("location");
    await first.body?.cancel().catch(() => {});
    if (!loc) {
      return { ok: false, sizeBytes: null, contentType: "video/mp4" };
    }
    const resolved = new URL(loc, candidateUrl).toString();
    // Warm the download redirect cache immediately so the client's first GET/Range hits cache in 0ms
    if (isSafePublicDownloadRedirectUrl(resolved)) {
      const { playUrlCache } = await import("./cache.server");
      const cacheKey = `${DOWNLOAD_REDIRECT_CACHE_PREFIX}${candidateUrl}`;
      playUrlCache.invalidate(cacheKey);
      await playUrlCache.getOrLoad(cacheKey, async () => resolved, {
        ttlMs: PLAY_URL_CACHE_TTLS.freshMs,
        staleTtlMs: PLAY_URL_CACHE_TTLS.staleMs,
        estimateBytes: () => resolved.length * 2 + 64,
      });
    }

    // Prefer HEAD on CDN to read full Content-Length without transferring video bytes;
    // fall back to Range: bytes=0-0 if CDN rejects HEAD.
    let second = await fetch(resolved, {
      method: "HEAD",
      redirect: "follow",
      signal: combinedSignal,
    });
    if (second.status === 405 || second.status === 501) {
      await second.body?.cancel().catch(() => {});
      second = await fetch(resolved, {
        headers: { Range: "bytes=0-0" },
        redirect: "follow",
        signal: combinedSignal,
      });
    }

    const ct = second.headers.get("content-type") || "video/mp4";
    const ok = (second.ok || second.status === 206) && isVideoLikeContentType(ct);
    const sizeBytes = ok ? parseTotalBytesFromHeaders(second.headers) : null;
    await second.body?.cancel().catch(() => {});
    return { ok, sizeBytes, contentType: ct };
  }

  const ct = first.headers.get("content-type") || "video/mp4";
  const ok = (first.ok || first.status === 206) && isVideoLikeContentType(ct);
  const sizeBytes = ok ? parseTotalBytesFromHeaders(first.headers) : null;
  await first.body?.cancel().catch(() => {});
  return { ok, sizeBytes, contentType: ct };
}

export async function resolveDownloadSource(
  admin: Admin,
  userId: string,
  target: DownloadTarget,
  options: {
    probeUpstream?: boolean;
    preferredAudioType?: YocinemaAudioType;
    preferredEndpoint?: YocinemaDownloadEndpoint;
    hintMunowatchId?: string;
    hintMunowatchSeriesCode?: string;
    hintSeasonNumber?: number;
    hintEpisodeNumber?: number;
    signal?: AbortSignal;
  } = {},
): Promise<ResolvedDownloadSource> {
  const {
    probeUpstream = true,
    preferredAudioType,
    preferredEndpoint,
    hintMunowatchId,
    hintMunowatchSeriesCode,
    hintSeasonNumber,
    hintEpisodeNumber,
    signal,
  } = options;

  const access = await verifyActiveSubscription(admin, userId);
  if (!access.hasUnlimitedAccess) {
    return { ok: false, reason: "premium-required" };
  }

  const q = admin.from("media_sources").select("*");
  const { data: src } = await (
    "movieId" in target ? q.eq("movie_id", target.movieId) : q.eq("episode_id", target.episodeId)
  ).maybeSingle();

  let filename = "moviestream-video.mp4";
  let yocinemaId = src?.yocinema_movie_id ?? null;
  let yocinemaSeason = src?.yocinema_season ?? hintSeasonNumber ?? null;
  let yocinemaEpisode = src?.yocinema_episode ?? hintEpisodeNumber ?? null;
  const munoMod = await import("./munowatch.server");
  const munoRef = munoMod.parseMunowatchRefFromVideoUrl(src?.video_url);
  let munowatchId: string | null =
    src?.munowatch_movie_id ??
    (munoRef && munoRef.kind !== "series" ? munoRef.id : null) ??
    hintMunowatchId ??
    null;
  let munowatchSeriesCode: string | null =
    src?.munowatch_series_code ??
    (munoRef && munoRef.kind === "series" ? munoRef.code : null) ??
    hintMunowatchSeriesCode ??
    null;
  let munowatchFallbackSizeBytes: number | null = null;
  let rescueTitle: string | null = null;
  let rescueVjName: string | null = null;
  let livePlayingUrl: string | null = null;

  const { getUnpublishedMoviesSnapshot, isLiveMovieUnpublished } = await import(
    "./unpublished-movies.server"
  );
  let unpublishedSnap: Awaited<ReturnType<typeof getUnpublishedMoviesSnapshot>> | null = null;
  try {
    unpublishedSnap = await getUnpublishedMoviesSnapshot();
  } catch {
    return {
      ok: false,
      reason: "source-unavailable",
      message: "Catalog availability check is temporarily unavailable. Please try again.",
    };
  }

  let directCdnDownloadUrl: string | null = null;

  if ("movieId" in target) {
    const { data: m } = await admin
      .from("movies")
      .select("*")
      .eq("id", target.movieId)
      .maybeSingle();
    if (m) {
      const mAny = m as {
        published?: boolean | null;
        title?: string | null;
        slug?: string | null;
        vj_name?: string | null;
        yocinema_id?: string | null;
        munowatch_id?: string | null;
        munowatch_series_code?: string | null;
        munowatch_size?: string | null;
        playback_url?: string | null;
      };
      if (
        mAny.published === false ||
        isLiveMovieUnpublished(
          { munowatch_id: mAny.munowatch_id, slug: mAny.slug },
          unpublishedSnap,
        )
      ) {
        return {
          ok: false,
          reason: "not-available",
          message: "This title is no longer available for download.",
        };
      }
      filename = sanitizeDownloadFilename(mAny.title || mAny.slug, "moviestream-movie");
      rescueTitle = mAny.title?.trim() || null;
      rescueVjName = mAny.vj_name?.trim() || null;
      if (!yocinemaId && mAny.yocinema_id) yocinemaId = mAny.yocinema_id;
      if (!munowatchId && mAny.munowatch_id) munowatchId = mAny.munowatch_id;
      if (!munowatchSeriesCode && mAny.munowatch_series_code) munowatchSeriesCode = mAny.munowatch_series_code;
      if (!munowatchId && !munowatchSeriesCode && mAny.slug) {
        const slugMwMatch = /-mw-(\d+)$/i.exec(mAny.slug.trim());
        if (slugMwMatch?.[1]) munowatchId = slugMwMatch[1];
      }
      if (mAny.playback_url) directCdnDownloadUrl = mAny.playback_url;
      munowatchFallbackSizeBytes = munoMod.parseMunowatchSizeBytes(mAny.munowatch_size);
    } else {
      const { lookupDirectCdnMovieByIdOrSlug } = await import("./direct-cdn.server");
      const directHit = lookupDirectCdnMovieByIdOrSlug(target.movieId);
      if (directHit) {
        if (
          isLiveMovieUnpublished(
            { munowatch_id: directHit.record.externalMovieId, slug: directHit.movie.slug },
            unpublishedSnap,
          )
        ) {
          return {
            ok: false,
            reason: "not-available",
            message: "This title is no longer available for download.",
          };
        }
        filename = sanitizeDownloadFilename(
          directHit.movie.title || directHit.movie.slug,
          "moviestream-movie",
        );
        munowatchId = directHit.record.externalMovieId;
        directCdnDownloadUrl = directHit.playbackUrl;
      } else {
        const { lookupLiveMunowatchStreamRef } = await import("./munowatch-live.server");
        const liveHit = await lookupLiveMunowatchStreamRef({ movieId: target.movieId });
        if (liveHit) {
          if (
            isLiveMovieUnpublished(
              { munowatch_id: liveHit.munowatchId, slug: liveHit.slug },
              unpublishedSnap,
            )
          ) {
            return {
              ok: false,
              reason: "not-available",
              message: "This title is no longer available for download.",
            };
          }
          filename = sanitizeDownloadFilename(liveHit.title || liveHit.slug, "moviestream-movie");
          rescueTitle = liveHit.title || null;
          munowatchId = liveHit.munowatchId;
          if (liveHit.playingurl && munoMod.isSafeMunowatchMediaUrl(liveHit.playingurl)) {
            livePlayingUrl = liveHit.playingurl;
          }
        }
      }
    }
  } else {
    const { data: ep } = await admin
      .from("episodes")
      .select("*")
      .eq("id", target.episodeId)
      .maybeSingle();
    if (ep) {
      const epAny = ep as {
        published?: boolean | null;
        title?: string | null;
        season_number?: number | null;
        episode_number?: number | null;
        series_id?: string | null;
        munowatch_episode_id?: string | null;
        munowatch_series_code?: string | null;
        munowatch_size?: string | null;
      };
      if (epAny.published === false) {
        return {
          ok: false,
          reason: "not-available",
          message: "This episode is no longer available for download.",
        };
      }
      const sNum = epAny.season_number ?? yocinemaSeason ?? 1;
      const eNum = epAny.episode_number ?? yocinemaEpisode ?? 1;
      if (!munowatchId && epAny.munowatch_episode_id) munowatchId = epAny.munowatch_episode_id;
      if (!munowatchSeriesCode && epAny.munowatch_series_code) munowatchSeriesCode = epAny.munowatch_series_code;
      munowatchFallbackSizeBytes = munoMod.parseMunowatchSizeBytes(epAny.munowatch_size);
      const pad = (n: number) => String(n).padStart(2, "0");
      let seriesTitle = "";
      if (ep.series_id) {
        const { data: s } = await admin
          .from("series")
          .select("title, slug, vj_name, yocinema_id, munowatch_series_code, published")
          .eq("id", ep.series_id)
          .maybeSingle();
        if (s) {
          const sAny = s as {
            published?: boolean | null;
            title?: string | null;
            slug?: string | null;
            vj_name?: string | null;
            yocinema_id?: string | null;
            munowatch_series_code?: string | null;
          };
          if (
            sAny.published === false ||
            isLiveMovieUnpublished(
              { munowatch_id: sAny.munowatch_series_code, slug: sAny.slug },
              unpublishedSnap,
            )
          ) {
            return {
              ok: false,
              reason: "not-available",
              message: "This series is no longer available for download.",
            };
          }
          seriesTitle = sAny.title || sAny.slug || "";
          rescueTitle = sAny.title?.trim() || null;
          rescueVjName = sAny.vj_name?.trim() || null;
          if (!yocinemaId && sAny.yocinema_id) yocinemaId = sAny.yocinema_id;
          if (!munowatchSeriesCode && sAny.munowatch_series_code) {
            munowatchSeriesCode = sAny.munowatch_series_code;
          }
        }
      }
      if (yocinemaSeason == null) yocinemaSeason = sNum;
      if (yocinemaEpisode == null) yocinemaEpisode = eNum;
      const rawName = seriesTitle
        ? `${seriesTitle} S${pad(sNum)}E${pad(eNum)}`
        : ep.title
          ? `${ep.title} S${pad(sNum)}E${pad(eNum)}`
          : `episode-s${pad(sNum)}e${pad(eNum)}`;
      filename = sanitizeDownloadFilename(rawName, `episode-s${pad(sNum)}e${pad(eNum)}`);
    } else {
      const { lookupLiveMunowatchStreamRef } = await import("./munowatch-live.server");
      const liveEp = await lookupLiveMunowatchStreamRef({ episodeId: target.episodeId });
      if (liveEp) {
        if (
          isLiveMovieUnpublished(
            { munowatch_id: liveEp.munowatchId, slug: liveEp.slug },
            unpublishedSnap,
          )
        ) {
          return {
            ok: false,
            reason: "not-available",
            message: "This episode is no longer available for download.",
          };
        }
        munowatchId = liveEp.munowatchId;
        filename = sanitizeDownloadFilename(liveEp.title || liveEp.slug, "moviestream-episode");
        if (liveEp.playingurl && munoMod.isSafeMunowatchMediaUrl(liveEp.playingurl)) {
          livePlayingUrl = liveEp.playingurl;
        }
      } else if (yocinemaSeason != null && yocinemaEpisode != null) {
        filename = sanitizeDownloadFilename(`episode-s${yocinemaSeason}e${yocinemaEpisode}`);
      }
    }
  }

  // 1. Bunny Stream MP4 (default provider; supports optional token signing when BUNNY_STREAM_TOKEN_AUTH_KEY is set)
  const {
    buildBunnySignedCdnUrl,
    getBunnyServerConfig,
    parseBunnyEmbedUrl,
    resolveBunnySourceFromMediaRow,
  } = await import("./bunny-stream.server");
  const bunnyCfg = getBunnyServerConfig();
  const bunnyRef = resolveBunnySourceFromMediaRow(
    src,
    bunnyCfg.defaultLibraryId ?? undefined,
    bunnyCfg.cdnHostname ?? undefined,
  );
  const bunnyVideoIdForDownload = bunnyRef?.videoId ?? src?.bunny_video_id?.trim() ?? null;
  if (bunnyVideoIdForDownload && bunnyCfg.cdnHostname) {
    const expiresUnixSec = Math.floor(Date.now() / 1000) + 60 * 60 * 6;
    const bunnyCandidates = ["play_1080p.mp4", "play_720p.mp4", "play_480p.mp4", "play_360p.mp4"]
      .map((fileName) =>
        buildBunnySignedCdnUrl({
          cdnHostname: bunnyCfg.cdnHostname!,
          videoId: bunnyVideoIdForDownload,
          fileName,
          tokenAuthKey: bunnyCfg.tokenAuthKey,
          expiresUnixSec,
        }),
      )
      .filter((u): u is string => Boolean(u));
    if (!probeUpstream && bunnyCandidates[1]) {
      return {
        ok: true,
        provider: "bunny",
        filename,
        sizeBytes: null,
        upstreamUrl: bunnyCandidates[1],
        requiresYocinemaKey: false,
        contentType: "video/mp4",
      };
    }
    for (const url of bunnyCandidates) {
      try {
        const res = await fetch(url, {
          method: "HEAD",
          headers: { "Accept-Encoding": "identity" },
          signal: AbortSignal.timeout(5000),
        });
        const ct = res.headers.get("content-type") || "video/mp4";
        const ok = (res.ok || res.status === 206) && isVideoLikeContentType(ct);
        const sizeBytes = ok ? parseTotalBytesFromHeaders(res.headers) : null;
        await res.body?.cancel().catch(() => {});
        if (ok) {
          return {
            ok: true,
            provider: "bunny",
            filename,
            sizeBytes,
            upstreamUrl: url,
            requiresYocinemaKey: false,
            contentType: ct,
          };
        }
      } catch {
        // Try next resolution
      }
    }
  }

  // 2. Supabase Storage uploaded file (6-hour signed attachment URL for slow mobile connections)
  if (src?.video_path) {
    const { data: signed } = await admin.storage
      .from("videos")
      .createSignedUrl(src.video_path, 60 * 60 * 6, { download: filename });
    if (signed?.signedUrl) {
      return {
        ok: true,
        provider: "storage",
        filename,
        sizeBytes: null,
        upstreamUrl: signed.signedUrl,
        requiresYocinemaKey: false,
        contentType: "video/mp4",
      };
    }
  }

  // 2a. Direct CDN MP4 download from movies.playback_url, media_sources.video_url, or movieslinks.txt
  const rejectedDirectUrls = new Set<string>();
  let directSourceUnavailable = false;
  const { classifyStreamingUrl } = await import("./direct-cdn");
  const { lookupDirectCdnRecordByExternalId } = await import("./direct-cdn.server");
  const directCandidates = [
    directCdnDownloadUrl,
    src?.video_url ?? null,
    munowatchId ? lookupDirectCdnRecordByExternalId(munowatchId)?.playbackUrl ?? null : null,
  ];
  let verifiedDirectDownloadUrl: string | null = null;
  for (const cand of directCandidates) {
    if (!cand) continue;
    const cls = classifyStreamingUrl(cand);
    if (
      cls.isPlayableDirect &&
      cls.normalizedUrl &&
      cls.kind !== "hls" &&
      !parseBunnyEmbedUrl(cls.normalizedUrl)
    ) {
      verifiedDirectDownloadUrl = cls.normalizedUrl;
      break;
    }
  }
  if (verifiedDirectDownloadUrl && !isHlsPlaylistUrl(verifiedDirectDownloadUrl)) {
    if (!probeUpstream) {
      return {
        ok: true,
        provider: "direct",
        filename,
        sizeBytes: munowatchFallbackSizeBytes,
        upstreamUrl: verifiedDirectDownloadUrl,
        requiresYocinemaKey: false,
        contentType: "video/mp4",
      };
    }
    try {
      const res = await fetch(verifiedDirectDownloadUrl, {
        method: "HEAD",
        headers: { "Accept-Encoding": "identity" },
        redirect: "follow",
        signal: AbortSignal.timeout(5000),
      });
      const ct = res.headers.get("content-type") || "video/mp4";
      const ok = (res.ok || res.status === 206) && isVideoLikeContentType(ct);
      const sizeBytes = ok
        ? parseTotalBytesFromHeaders(res.headers) ?? munowatchFallbackSizeBytes
        : null;
      await res.body?.cancel().catch(() => {});
      if (ok) {
        return {
          ok: true,
          provider: "direct",
          filename,
          sizeBytes,
          upstreamUrl: verifiedDirectDownloadUrl,
          requiresYocinemaKey: false,
          contentType: ct,
        };
      }
      // Remember that this URL failed validation so section 4 never serves it as an MP4,
      // while still falling through to section 2b to rescue via SoftWatch when possible.
      rejectedDirectUrls.add(verifiedDirectDownloadUrl);
      if (src?.video_url && src.video_url.trim() === verifiedDirectDownloadUrl) {
        rejectedDirectUrls.add(src.video_url);
      }
      directSourceUnavailable = true;
      if (!munowatchId && !munowatchSeriesCode && !rescueTitle) {
        return {
          ok: false,
          reason: "source-unavailable",
          message: "The video file for this title is currently unavailable for download.",
        };
      }
    } catch {
      if (!munowatchId && !munowatchSeriesCode && !rescueTitle) {
        return {
          ok: true,
          provider: "direct",
          filename,
          sizeBytes: munowatchFallbackSizeBytes,
          upstreamUrl: verifiedDirectDownloadUrl,
          requiresYocinemaKey: false,
          contentType: "video/mp4",
        };
      }
    }
  }

  // 2b. Munowatch / SoftWatch resolved CDN MP4 download (always fetched server-side without Referer)
  if (munowatchId || munowatchSeriesCode || rescueTitle) {
    if (munowatchId && livePlayingUrl && !isHlsPlaylistUrl(livePlayingUrl)) {
      void munoMod.seedMunowatchPlayUrlCache(munowatchId, livePlayingUrl, { memoryOnly: true }).catch(() => {});
    }
    const trySoftwatchTitleRescue = async (): Promise<string | null> => {
      if (!rescueTitle || !munoMod.isSoftwatchBackupAvailable()) return null;
      const { resolveSoftwatchBackupPlayUrlByTitle } = await import("./softwatch-backup.server");
      const titleHit = await resolveSoftwatchBackupPlayUrlByTitle({
        title: rescueTitle,
        vjName: rescueVjName,
        mediaType: "movieId" in target ? "movie" : "episode",
        seasonNumber: yocinemaSeason ?? 1,
        episodeNumber: yocinemaEpisode ?? 1,
        validateUrl: munoMod.isSafeMunowatchMediaUrl,
      }).catch(() => null);
      if (titleHit?.resolvedUrl && !isHlsPlaylistUrl(titleHit.resolvedUrl)) {
        if (munowatchId) {
          void munoMod
            .seedMunowatchPlayUrlCache(munowatchId, titleHit.resolvedUrl, { memoryOnly: true })
            .catch(() => {});
        }
        return titleHit.resolvedUrl;
      }
      return null;
    };

    const probeMunoUrl = async (
      candidateUrl: string,
    ): Promise<{ ok: boolean; sizeBytes: number | null; contentType: string }> => {
      const res = await munoMod.fetchMunowatchMediaSafe(
        candidateUrl,
        { "Accept-Encoding": "identity" },
        AbortSignal.timeout(7000),
        "HEAD",
      );
      const ct = res.headers.get("content-type") || "video/mp4";
      const ok = (res.ok || res.status === 206) && isVideoLikeContentType(ct);
      const sizeBytes = ok ? parseTotalBytesFromHeaders(res.headers) ?? munowatchFallbackSizeBytes : null;
      await res.body?.cancel().catch(() => {});
      return { ok, sizeBytes, contentType: ct };
    };

    let munoUrl: string | null = livePlayingUrl && !isHlsPlaylistUrl(livePlayingUrl) ? livePlayingUrl : null;
    if (!munoUrl && munowatchId) {
      const resolvedById = await munoMod.resolveMunowatchPlayUrl(munowatchId).catch(() => null);
      if (resolvedById && !isHlsPlaylistUrl(resolvedById)) munoUrl = resolvedById;
    }
    if (!munoUrl && munowatchSeriesCode) {
      const seriesRes = await munoMod
        .resolveMunowatchSeriesPlayUrl(
          munowatchSeriesCode,
          yocinemaSeason ?? 1,
          yocinemaEpisode ?? 1,
        )
        .catch(() => null);
      if (seriesRes?.cdnUrl && !isHlsPlaylistUrl(seriesRes.cdnUrl)) munoUrl = seriesRes.cdnUrl;
    }
    if (!munoUrl) {
      munoUrl = await trySoftwatchTitleRescue();
    }

    if (munoUrl && munoMod.isSafeMunowatchMediaUrl(munoUrl) && !isHlsPlaylistUrl(munoUrl)) {
      const munoMeta = {
        ...(munowatchId ? { munowatchId } : {}),
        ...(munowatchSeriesCode ? { munowatchSeriesCode } : {}),
        ...(yocinemaSeason != null ? { seasonNumber: yocinemaSeason } : {}),
        ...(yocinemaEpisode != null ? { episodeNumber: yocinemaEpisode } : {}),
      };
      if (!probeUpstream) {
        return {
          ok: true,
          provider: "munowatch",
          filename,
          sizeBytes: munowatchFallbackSizeBytes,
          upstreamUrl: munoUrl,
          ...munoMeta,
          requiresYocinemaKey: false,
          contentType: "video/mp4",
        };
      }
      try {
        const probe = await probeMunoUrl(munoUrl);
        if (probe.ok) {
          return {
            ok: true,
            provider: "munowatch",
            filename,
            sizeBytes: probe.sizeBytes,
            upstreamUrl: munoUrl,
            ...munoMeta,
            requiresYocinemaKey: false,
            contentType: probe.contentType,
          };
        }
        // Primary URL returned 404/403/503 or non-MP4 -> try SoftWatch title rescue once!
        const rescued = await trySoftwatchTitleRescue();
        if (rescued && rescued !== munoUrl && munoMod.isSafeMunowatchMediaUrl(rescued)) {
          const rescuedProbe = await probeMunoUrl(rescued);
          if (rescuedProbe.ok) {
            return {
              ok: true,
              provider: "munowatch",
              filename,
              sizeBytes: rescuedProbe.sizeBytes,
              upstreamUrl: rescued,
              ...munoMeta,
              requiresYocinemaKey: false,
              contentType: rescuedProbe.contentType,
            };
          }
        }
      } catch {
        // Still allow download with cached size metadata
        return {
          ok: true,
          provider: "munowatch",
          filename,
          sizeBytes: munowatchFallbackSizeBytes,
          upstreamUrl: munoUrl,
          ...munoMeta,
          requiresYocinemaKey: false,
          contentType: "video/mp4",
        };
      }
    }
  }

  // 3. YOCINEMA fallback full movie / episode download endpoint:
  //    Movie:   GET {YOCINEMA_API_BASE_URL}/movies/{id}/download.mp4?type=translated (with X-API-Key)
  //    Episode: GET {YOCINEMA_API_BASE_URL}/movies/{id}/episodes/{season}/{episode}/download.mp4?type=translated (with X-API-Key)
  if (yocinemaId && yocinemaConfigured()) {
    const candidates: Array<{
      audioType: YocinemaAudioType;
      endpoint: YocinemaDownloadEndpoint;
      url: string;
    }> = [];

    if (preferredAudioType && preferredEndpoint) {
      candidates.push({
        audioType: preferredAudioType,
        endpoint: preferredEndpoint,
        url: buildYocinemaCandidateUrl(
          yocinemaId,
          yocinemaSeason,
          yocinemaEpisode,
          preferredAudioType,
          preferredEndpoint,
        ),
      });
    }

    const defaults: Array<[YocinemaAudioType, YocinemaDownloadEndpoint]> = [
      ["translated", "download"],
      ["original", "download"],
      ["translated", "play"],
      ["original", "play"],
    ];

    for (const [audioType, endpoint] of defaults) {
      if (candidates.some((c) => c.audioType === audioType && c.endpoint === endpoint)) continue;
      candidates.push({
        audioType,
        endpoint,
        url: buildYocinemaCandidateUrl(yocinemaId, yocinemaSeason, yocinemaEpisode, audioType, endpoint),
      });
    }

    if (!probeUpstream) {
      const first = candidates[0]!;
      return {
        ok: true,
        provider: "yocinema",
        filename,
        sizeBytes: null,
        upstreamUrl: first.url,
        yocinemaAudioType: first.audioType,
        yocinemaEndpoint: first.endpoint,
        requiresYocinemaKey: true,
        contentType: "video/mp4",
      };
    }

    for (const candidate of candidates) {
      try {
        const probe = await probeYocinemaCandidate(candidate.url, signal);
        if (probe.ok) {
          return {
            ok: true,
            provider: "yocinema",
            filename,
            sizeBytes: probe.sizeBytes,
            upstreamUrl: candidate.url,
            yocinemaAudioType: candidate.audioType,
            yocinemaEndpoint: candidate.endpoint,
            requiresYocinemaKey: true,
            contentType: probe.contentType,
          };
        }
      } catch (err) {
        if (isAbortError(err)) throw err;
        // Try next candidate
      }
    }

    if (!src?.video_path && !src?.bunny_video_id && (!src?.video_url || /\.m3u8($|\?)/i.test(src.video_url))) {
      return {
        ok: false,
        reason: "source-unavailable",
        message: "The video file for this title is currently unavailable from the media server.",
      };
    }
  }

  // 4. Direct MP4 URL (exclude HLS playlists, munowatch:// refs, Bunny embed HTML pages, and rejected URLs)
  if (
    src?.video_url &&
    !rejectedDirectUrls.has(src.video_url) &&
    !rejectedDirectUrls.has(src.video_url.trim()) &&
    !src.video_url.startsWith("munowatch://") &&
    !isHlsPlaylistUrl(src.video_url) &&
    !parseBunnyEmbedUrl(src.video_url)
  ) {
    if (!probeUpstream) {
      return {
        ok: true,
        provider: "direct",
        filename,
        sizeBytes: null,
        upstreamUrl: src.video_url,
        requiresYocinemaKey: false,
        contentType: "video/mp4",
      };
    }
    try {
      const res = await fetch(src.video_url, {
        method: "HEAD",
        headers: { "Accept-Encoding": "identity" },
        redirect: "follow",
        signal: AbortSignal.timeout(5000),
      });
      const ct = res.headers.get("content-type") || "video/mp4";
      const ok = (res.ok || res.status === 206) && isVideoLikeContentType(ct);
      const sizeBytes = ok ? parseTotalBytesFromHeaders(res.headers) : null;
      await res.body?.cancel().catch(() => {});
      if (ok) {
        return {
          ok: true,
          provider: "direct",
          filename,
          sizeBytes,
          upstreamUrl: src.video_url,
          requiresYocinemaKey: false,
          contentType: ct,
        };
      }
      directSourceUnavailable = true;
    } catch {
      return {
        ok: true,
        provider: "direct",
        filename,
        sizeBytes: null,
        upstreamUrl: src.video_url,
        requiresYocinemaKey: false,
        contentType: "video/mp4",
      };
    }
  }

  if (directSourceUnavailable) {
    return {
      ok: false,
      reason: "source-unavailable",
      message: "The video file for this title is currently unavailable for download.",
    };
  }

  return { ok: false, reason: "not-available" };
}

const TRANSIENT_DOWNLOAD_STATUSES = new Set([502, 503, 504]);

async function fetchDirectDownloadWithRetry(
  url: string,
  extraHeaders: Record<string, string>,
  signal: AbortSignal,
  reqMethod: "GET" | "HEAD",
): Promise<Response> {
  let attempt = 0;
  while (true) {
    attempt++;
    const res = await fetch(url, {
      method: reqMethod,
      headers: extraHeaders,
      redirect: "follow",
      signal,
    });
    if (TRANSIENT_DOWNLOAD_STATUSES.has(res.status) && attempt < 2 && !signal.aborted) {
      await res.body?.cancel().catch(() => {});
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    return res;
  }
}

/**
 * Authorizes a premium movie/episode download and either:
 * 1. Forwards an HTTP 302 redirect straight to the provider's Cloudflare CDN edge (default fast path
 *    for full Range resume, ETag validation, and zero serverless transfer timeouts), OR
 * 2. Streams bytes with full Range / If-Range / ETag / Last-Modified / 416 support when `?proxy=1`
 *    is requested or the upstream serves bytes directly without a redirect.
 */
export function isOpenEndedStartRange(range: string | null): boolean {
  if (!range) return true;
  return /^bytes=0-\s*$/i.test(range.trim());
}

export function shouldAttemptBrandedTranscode(
  reqUrl: URL,
  reqMethod: "GET" | "HEAD",
  range: string | null,
): boolean {
  return (
    reqMethod === "GET" &&
    isOpenEndedStartRange(range) &&
    reqUrl.searchParams.get("raw") !== "1" &&
    typeof process !== "undefined" &&
    Boolean(process.versions?.node) &&
    !(typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") &&
    process.env["VERCEL"] !== "1" &&
    !process.env["VITEST"] &&
    process.env["DISABLE_BRANDED_DOWNLOADS"] !== "1"
  );
}

export async function serveDownloadRequest(
  request: Request,
  admin: Admin,
  userId: string,
  target: DownloadTarget,
  options: {
    overrideFilename?: string;
    preferredAudioType?: YocinemaAudioType;
    preferredEndpoint?: YocinemaDownloadEndpoint;
    hintMunowatchId?: string;
    hintMunowatchSeriesCode?: string;
    hintSeasonNumber?: number;
    hintEpisodeNumber?: number;
  } = {},
): Promise<Response> {
  const reqUrl = new URL(request.url);
  const forceProxy = reqUrl.searchParams.get("proxy") === "1";
  // Web browser device downloads pass `?attachment=1` so the browser saves the file directly
  // into the device's Files/Downloads folder via `Content-Disposition: attachment` instead of
  // navigating to a cross-origin MP4 player page.
  const forceAttachment = reqUrl.searchParams.get("attachment") === "1";

  // When ticket already validated the winning audioType/endpoint or Munowatch ID, skip redundant upstream probing
  // and go straight to redirecting or streaming the file!
  const skipProbe = Boolean(
    (options.preferredAudioType && options.preferredEndpoint) ||
      options.hintMunowatchId ||
      options.hintMunowatchSeriesCode,
  );

  const resolved = await resolveDownloadSource(admin, userId, target, {
    probeUpstream: !skipProbe,
    ...(options.preferredAudioType ? { preferredAudioType: options.preferredAudioType } : {}),
    ...(options.preferredEndpoint ? { preferredEndpoint: options.preferredEndpoint } : {}),
    ...(options.hintMunowatchId ? { hintMunowatchId: options.hintMunowatchId } : {}),
    ...(options.hintMunowatchSeriesCode
      ? { hintMunowatchSeriesCode: options.hintMunowatchSeriesCode }
      : {}),
    ...(options.hintSeasonNumber != null ? { hintSeasonNumber: options.hintSeasonNumber } : {}),
    ...(options.hintEpisodeNumber != null ? { hintEpisodeNumber: options.hintEpisodeNumber } : {}),
    signal: request.signal,
  });

  if (!resolved.ok) {
    if (resolved.reason === "premium-required") {
      return new Response(
        JSON.stringify({ error: "Active premium subscription required for downloads" }),
        { status: 403, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }
    return new Response(
      JSON.stringify({ error: resolved.message || "Download source not found" }),
      { status: 404, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  }

  const filename = options.overrideFilename
    ? sanitizeDownloadFilename(options.overrideFilename)
    : resolved.filename;

  const reqMethod: "GET" | "HEAD" = request.method === "HEAD" ? "HEAD" : "GET";
  const range = request.headers.get("range");
  const ifRange = request.headers.get("if-range");
  const allowBrandedNodeTranscode = shouldAttemptBrandedTranscode(reqUrl, reqMethod, range);

  const brandedMod = allowBrandedNodeTranscode
    ? await import("./branded-download.server").catch(() => null)
    : null;
  const wantsBrandedTranscode = Boolean(brandedMod?.canRunBrandedDownloadTranscode());

  // Request raw uncompressed bytes from upstream so Content-Length matches the exact full MP4
  // file size and never gets chunk-compressed or altered mid-stream.
  // When FFmpeg logo branding is active, strip open-ended `Range: bytes=0-` headers so upstream
  // replies with 200 OK instead of 206 Partial Content and branding is never bypassed.
  const extraHeaders: Record<string, string> = {
    "Accept-Encoding": "identity",
  };
  if (!wantsBrandedTranscode) {
    if (range) extraHeaders["Range"] = range;
    if (ifRange) extraHeaders["If-Range"] = ifRange;
  }

  const munoMod = await import("./munowatch.server");
  const isMunoApiOrigin = munoMod.isMunowatchApiOriginUrl(resolved.upstreamUrl);

  try {
    // Resolve cached Hop-1 CDN edge URL for YOCINEMA without reading a body from the 302/307 redirect.
    let directEdgeUrl: string | null = null;
    if (resolved.requiresYocinemaKey) {
      directEdgeUrl = await resolveYocinemaDownloadRedirect(resolved.upstreamUrl, {
        signal: request.signal,
      }).catch(() => null);
    } else if (
      resolved.provider !== "munowatch" &&
      !isMunoApiOrigin &&
      isSafePublicDownloadRedirectUrl(resolved.upstreamUrl)
    ) {
      // Bunny, Supabase signed storage, and public direct HTTPS URLs can redirect straight to edge storage.
      // (Munowatch and Munowatch API-origin URLs stay on the server proxy path so ?api_key= stays private.)
      directEdgeUrl = resolved.upstreamUrl;
    }

    // Default fast path: forward HTTP 302 redirect directly to the Cloudflare/CDN edge for mobile apps
    // and direct Range resumers. When `?attachment=1` is requested by web browsers (mobile or desktop),
    // ALWAYS keep on the server stream path so `Content-Disposition: attachment; filename="...mp4"`
    // and `Content-Type: video/mp4` are enforced and the browser saves the actual .mp4 file.
    const canRedirectEdge =
      !forceProxy &&
      !wantsBrandedTranscode &&
      !forceAttachment &&
      Boolean(directEdgeUrl && isSafePublicDownloadRedirectUrl(directEdgeUrl));

    if (canRedirectEdge && directEdgeUrl) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: directEdgeUrl,
          "Cache-Control": "private, no-store, no-cache, must-revalidate",
          "CDN-Cache-Control": "no-store",
          "Accept-Ranges": "bytes",
          "X-Download-Resumable": "1",
          "X-Download-Filename": encodeURIComponent(filename),
          Vary: "Range",
        },
      });
    }

    if (isHlsPlaylistUrl(directEdgeUrl ?? resolved.upstreamUrl)) {
      return new Response(
        JSON.stringify({
          error: "This stream is an HLS playlist and cannot be downloaded directly as an MP4 file.",
        }),
        { status: 422, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }

    // Proxy / attachment path: streams straight to device Files with Content-Disposition: attachment,
    // full Range / If-Range / ETag / Last-Modified / 416 support, and transparent expired-link refresh.
    let activeUpstreamUrl = directEdgeUrl ?? resolved.upstreamUrl;
    let activeUsesYocinemaKey = !directEdgeUrl && resolved.requiresYocinemaKey;
    let upstream: Response;
    if (directEdgeUrl) {
      upstream = await fetchDirectDownloadWithRetry(directEdgeUrl, extraHeaders, request.signal, reqMethod);
      // If cached signed CDN link expired, refresh Hop-1 once transparently
      if (
        resolved.requiresYocinemaKey &&
        (upstream.status === 401 || upstream.status === 403 || upstream.status === 404 || upstream.status === 410)
      ) {
        await upstream.body?.cancel().catch(() => {});
        await invalidateYocinemaDownloadRedirect(resolved.upstreamUrl);
        const refreshedUrl = await resolveYocinemaDownloadRedirect(resolved.upstreamUrl, {
          forceRefresh: true,
          signal: request.signal,
        }).catch(() => null);
        if (refreshedUrl) {
          activeUpstreamUrl = refreshedUrl;
          activeUsesYocinemaKey = false;
          upstream = await fetchDirectDownloadWithRetry(refreshedUrl, extraHeaders, request.signal, reqMethod);
        }
      }
    } else if (resolved.requiresYocinemaKey) {
      upstream = await fetchYocinemaAsset(resolved.upstreamUrl, extraHeaders, request.signal, reqMethod);
    } else if (resolved.provider === "munowatch" || isMunoApiOrigin) {
      upstream = await munoMod.fetchMunowatchMediaSafe(
        resolved.upstreamUrl,
        extraHeaders,
        request.signal,
        reqMethod,
      );
      const initialCt = upstream.headers.get("content-type");
      const needsMunoRefresh =
        upstream.status === 401 ||
        upstream.status === 403 ||
        upstream.status === 404 ||
        upstream.status === 410 ||
        upstream.status === 502 ||
        upstream.status === 503 ||
        upstream.status === 504 ||
        ((upstream.ok || upstream.status === 206) && !isVideoLikeContentType(initialCt));
      if (needsMunoRefresh && (resolved.munowatchId || resolved.munowatchSeriesCode)) {
        await upstream.body?.cancel().catch(() => {});
        let refreshedMunoUrl: string | null = null;
        if (resolved.munowatchId) {
          await munoMod.invalidateMunowatchPlayUrl(resolved.munowatchId, { markExpired: true });
          refreshedMunoUrl = await munoMod
            .resolveMunowatchPlayUrl(resolved.munowatchId, { forceRefresh: true })
            .catch(() => null);
        }
        if (!refreshedMunoUrl && resolved.munowatchSeriesCode) {
          const refreshedSeries = await munoMod
            .resolveMunowatchSeriesPlayUrl(
              resolved.munowatchSeriesCode,
              resolved.seasonNumber ?? 1,
              resolved.episodeNumber ?? 1,
              { forceRefresh: true },
            )
            .catch(() => null);
          refreshedMunoUrl = refreshedSeries?.cdnUrl ?? null;
        }
        if (refreshedMunoUrl && munoMod.isSafeMunowatchMediaUrl(refreshedMunoUrl)) {
          activeUpstreamUrl = refreshedMunoUrl;
          activeUsesYocinemaKey = false;
          upstream = await munoMod.fetchMunowatchMediaSafe(
            refreshedMunoUrl,
            extraHeaders,
            request.signal,
            reqMethod,
          );
        }
      }
    } else {
      upstream = await fetchDirectDownloadWithRetry(
        resolved.upstreamUrl,
        extraHeaders,
        request.signal,
        reqMethod,
      );
    }

    // If a skipped-probe direct fetch failed with a non-416 error, fall back through probe candidates once.
    if (skipProbe && !upstream.ok && upstream.status !== 206 && upstream.status !== 416) {
      await upstream.body?.cancel().catch(() => {});
      const fallback = await resolveDownloadSource(admin, userId, target, {
        probeUpstream: true,
        signal: request.signal,
      });
      if (!fallback.ok) {
        return new Response(
          JSON.stringify({ error: fallback.message || "Download source not found" }),
          {
            status: fallback.reason === "premium-required" ? 403 : 404,
            headers: { "content-type": "application/json", "cache-control": "no-store" },
          },
        );
      }
      activeUpstreamUrl = fallback.upstreamUrl;
      activeUsesYocinemaKey = fallback.requiresYocinemaKey;
      upstream = fallback.requiresYocinemaKey
        ? await fetchYocinemaAsset(fallback.upstreamUrl, extraHeaders, request.signal, reqMethod)
        : fallback.provider === "munowatch" || munoMod.isMunowatchApiOriginUrl(fallback.upstreamUrl)
          ? await munoMod.fetchMunowatchMediaSafe(fallback.upstreamUrl, extraHeaders, request.signal, reqMethod)
          : await fetchDirectDownloadWithRetry(fallback.upstreamUrl, extraHeaders, request.signal, reqMethod);
    }

    // Preserve 416 Range Not Satisfiable with Content-Range so resuming clients learn exact total size
    if (upstream.status === 416) {
      const h416 = new Headers({ "cache-control": "no-store", "accept-ranges": "bytes" });
      const cr = upstream.headers.get("content-range");
      if (cr) h416.set("Content-Range", cr);
      await upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: 416, headers: h416 });
    }

    const upstreamCt = upstream.headers.get("content-type");
    if ((!upstream.ok && upstream.status !== 206) || !isVideoLikeContentType(upstreamCt)) {
      await upstream.body?.cancel().catch(() => {});
      const isTransient = upstream.status === 429 || upstream.status >= 500 || upstream.status === 408;
      return new Response(
        JSON.stringify({
          error: isTransient ? "temporary_network_error" : `Upstream download unavailable (${upstream.status})`,
          retryable: isTransient,
        }),
        {
          status: isTransient ? 503 : upstream.status >= 400 ? upstream.status : 502,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
            ...(isTransient ? { "retry-after": "3" } : {}),
          },
        },
      );
    }

    // Burn the MovieStream top-right logo badge into full-file MP4 downloads when FFmpeg is
    // available on the server, falling back cleanly to the verified raw upstream stream if busy/failed.
    let brandedFallbackReason: string | null = null;
    if (wantsBrandedTranscode && brandedMod && upstream.status === 200) {
      const finalMediaUrl =
        upstream.url && /^https?:\/\//i.test(upstream.url) ? upstream.url : activeUpstreamUrl;
      const ffmpegHeaders: Record<string, string> = {};
      if (activeUsesYocinemaKey && finalMediaUrl === activeUpstreamUrl) {
        const key = getYocinemaApiKeyForServer();
        if (key) ffmpegHeaders["X-API-Key"] = key;
      }
      const branded = await brandedMod.createBrandedDownloadStream({
        sourceUrl: finalMediaUrl,
        extraHeaders: ffmpegHeaders,
        signal: request.signal,
      });
      if (branded.ok) {
        await upstream.body?.cancel().catch(() => {});
        const brandedHeaders = new Headers({
          "Content-Type": "video/mp4",
          "Content-Disposition": buildContentDisposition(filename),
          "Cache-Control": "private, no-store",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
          "X-MovieStream-Branded": "1",
        });
        return new Response(branded.stream, {
          status: 200,
          headers: brandedHeaders,
        });
      }
      brandedFallbackReason = branded.reason;
      console.warn("[Download] branded transcode fallback:", branded.reason);
    }

    const headers = new Headers();
    const resolvedCt = resolveDownloadContentType(upstreamCt);
    headers.set("Content-Type", resolvedCt);
    headers.set("Content-Disposition", buildContentDisposition(filename));
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Accel-Buffering", "no");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-MovieStream-Branded", "0");
    if (brandedFallbackReason) {
      const safeReason = brandedFallbackReason.replace(/[^a-z0-9_:-]/gi, "_").slice(0, 64);
      if (safeReason) headers.set("X-MovieStream-Branded-Fallback", safeReason);
    }
    for (const key of ["content-length", "content-range", "etag", "last-modified"]) {
      const val = upstream.headers.get(key);
      if (val) headers.set(key, val);
    }
    // Never synthesize Content-Length from approximate metadata sizes; trust only exact upstream lengths.

    if (request.method === "HEAD") {
      await upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: upstream.status, headers });
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch (err) {
    if (isAbortError(err, request)) {
      return new Response(null, { status: 499 });
    }
    console.error("[Download] stream error:", err);
    return new Response(
      JSON.stringify({
        error: "temporary_network_error",
        retryable: true,
        message: "Download connection interrupted — resume with Range header.",
      }),
      {
        status: 503,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "retry-after": "3",
        },
      },
    );
  }
}

/**
 * Streams a verified Axis (non-translated / Nigerian) MP4 file as a same-origin attachment
 * so both mobile and desktop browsers reliably save the actual `.mp4` file instead of
 * opening a cross-origin CDN link inline.
 */
export async function serveAxisDownloadRequest(
  request: Request,
  admin: Admin,
  payload: DownloadTicketPayload,
): Promise<Response> {
  const detailPath = payload.axisDetailPath?.trim();
  if (!detailPath) {
    return new Response(JSON.stringify({ error: "Invalid download ticket" }), {
      status: 400,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  const access = await verifyActiveSubscription(admin, payload.userId);
  if (!access.hasUnlimitedAccess) {
    return new Response(
      JSON.stringify({ error: "Active premium subscription required for downloads" }),
      { status: 403, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  }

  try {
    const { getAxisStream, pickPlayableQualities } = await import("./yocinema-axis.server");
    const streamRes = await getAxisStream({
      detailPath,
      type: payload.axisType === "tv" ? "tv" : "movie",
      season: payload.axisSeason,
      episode: payload.axisEpisode,
    });
    const { qualities, best } = pickPlayableQualities(streamRes);
    const allPlayable = qualities.length > 0 ? qualities : best ? [best] : [];
    const mp4Candidates = allPlayable.filter((q) => {
      const candidate = (q.downloadUrl || q.url || "").trim();
      return Boolean(candidate) && !isHlsPlaylistUrl(candidate);
    });
    const chosen =
      (payload.axisResolution
        ? mp4Candidates.find((q) => q.resolution === payload.axisResolution)
        : undefined) ??
      mp4Candidates[0];

    const targetUrl = (chosen?.downloadUrl || chosen?.url || "").trim();
    if (!targetUrl || !isSafePublicDownloadRedirectUrl(targetUrl)) {
      return new Response(
        JSON.stringify({ error: "No direct MP4 file is available for this title." }),
        { status: 404, headers: { "content-type": "application/json", "cache-control": "no-store" } },
      );
    }

    const filename = sanitizeDownloadFilename(payload.filename, streamRes.title || "moviestream-video");
    const reqMethod: "GET" | "HEAD" = request.method === "HEAD" ? "HEAD" : "GET";
    const reqUrl = new URL(request.url);
    const range = request.headers.get("range");
    const ifRange = request.headers.get("if-range");
    const allowBrandedNodeTranscode = shouldAttemptBrandedTranscode(reqUrl, reqMethod, range);
    const brandedMod = allowBrandedNodeTranscode
      ? await import("./branded-download.server").catch(() => null)
      : null;
    const wantsBrandedTranscode = Boolean(brandedMod?.canRunBrandedDownloadTranscode());
    const extraHeaders: Record<string, string> = { "Accept-Encoding": "identity" };
    if (!wantsBrandedTranscode) {
      if (range) extraHeaders["Range"] = range;
      if (ifRange) extraHeaders["If-Range"] = ifRange;
    }

    const upstream = await fetchDirectDownloadWithRetry(targetUrl, extraHeaders, request.signal, reqMethod);

    if (upstream.status === 416) {
      const h416 = new Headers({ "cache-control": "no-store", "accept-ranges": "bytes" });
      const cr = upstream.headers.get("content-range");
      if (cr) h416.set("Content-Range", cr);
      await upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: 416, headers: h416 });
    }

    const upstreamCt = upstream.headers.get("content-type");
    if ((!upstream.ok && upstream.status !== 206) || !isVideoLikeContentType(upstreamCt)) {
      await upstream.body?.cancel().catch(() => {});
      const isTransient = upstream.status === 429 || upstream.status >= 500 || upstream.status === 408;
      return new Response(
        JSON.stringify({
          error: isTransient ? "temporary_network_error" : `Upstream download unavailable (${upstream.status})`,
          retryable: isTransient,
        }),
        {
          status: isTransient ? 503 : upstream.status >= 400 ? upstream.status : 502,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
            ...(isTransient ? { "retry-after": "3" } : {}),
          },
        },
      );
    }

    // Embed the MovieStream logo badge onto full-file MP4 downloads when FFmpeg is available,
    // falling back cleanly to the verified raw upstream MP4 if FFmpeg is busy or unavailable.
    let brandedFallbackReason: string | null = null;
    if (wantsBrandedTranscode && brandedMod && upstream.status === 200) {
      const finalMediaUrl =
        upstream.url && /^https?:\/\//i.test(upstream.url) ? upstream.url : targetUrl;
      const branded = await brandedMod.createBrandedDownloadStream({
        sourceUrl: finalMediaUrl,
        signal: request.signal,
      });
      if (branded.ok) {
        await upstream.body?.cancel().catch(() => {});
        const brandedHeaders = new Headers({
          "Content-Type": "video/mp4",
          "Content-Disposition": buildContentDisposition(filename),
          "Cache-Control": "private, no-store",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
          "X-MovieStream-Branded": "1",
        });
        return new Response(branded.stream, {
          status: 200,
          headers: brandedHeaders,
        });
      }
      brandedFallbackReason = branded.reason;
      console.warn("[Download] axis branded transcode fallback:", branded.reason);
    }

    const headers = new Headers();
    headers.set("Content-Type", resolveDownloadContentType(upstreamCt));
    headers.set("Content-Disposition", buildContentDisposition(filename));
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "private, no-store");
    headers.set("X-Accel-Buffering", "no");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-MovieStream-Branded", "0");
    if (brandedFallbackReason) {
      const safeReason = brandedFallbackReason.replace(/[^a-z0-9_:-]/gi, "_").slice(0, 64);
      if (safeReason) headers.set("X-MovieStream-Branded-Fallback", safeReason);
    }
    for (const key of ["content-length", "content-range", "etag", "last-modified"]) {
      const val = upstream.headers.get(key);
      if (val) headers.set(key, val);
    }
    // Never synthesize Content-Length from approximate size_mb metadata.

    if (request.method === "HEAD") {
      await upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: upstream.status, headers });
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch (err) {
    if (isAbortError(err, request)) {
      return new Response(null, { status: 499 });
    }
    console.error("[Download] axis stream error:", err);
    return new Response(
      JSON.stringify({
        error: "temporary_network_error",
        retryable: true,
        message: "Download connection interrupted — resume with Range header.",
      }),
      {
        status: 503,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "retry-after": "3",
        },
      },
    );
  }
}
