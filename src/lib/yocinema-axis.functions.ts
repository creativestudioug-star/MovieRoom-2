import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { AXIS_NON_TRANSLATED_ENABLED, HIDE_ALL_PUBLIC_CATALOG } from "./catalog";
const HIDE_AXIS_MOVIES = HIDE_ALL_PUBLIC_CATALOG || !AXIS_NON_TRANSLATED_ENABLED;
import type {
  AxisAdminCacheStats,
  AxisAdminDashboardData,
  AxisBrowseFilters,
  AxisBrowseResponse,
  AxisHomeResponse,
  AxisQuality,
  AxisSearchSuggestion,
  AxisSeasonsResponse,
  AxisSportsClip,
  AxisSportsLeague,
  AxisSportsMatch,
  AxisSubject,
  AxisTitleDetails,
} from "./yocinema-axis.server";

export type {
  AxisAdminCacheStats,
  AxisAdminDashboardData,
  AxisBrowseFilters,
  AxisBrowseResponse,
  AxisHomeResponse,
  AxisQuality,
  AxisSearchSuggestion,
  AxisSeasonsResponse,
  AxisSportsClip,
  AxisSportsLeague,
  AxisSportsMatch,
  AxisSubject,
  AxisTitleDetails,
};

export type AxisClientCaption = {
  id: string;
  lan: string;
  lanName: string;
  vttUrl: string;
  delay: number;
  isDefault: boolean;
};

export type AxisPlaybackResult =
  | {
      ok: true;
      title: string;
      detailPath: string;
      type: "movie" | "tv";
      season?: number;
      episode?: number;
      availableSeasons?: number[];
      qualities: Array<{
        resolution: number;
        label: string;
        sizeMb: number | null;
        durationSec: number | null;
        codec: string | null;
        url: string;
        downloadUrl: string | null;
      }>;
      url: string;
      previewRemaining: number | null;
      isPremium: boolean;
      resolveMs?: number;
    }
  | {
      ok: false;
      reason: "preview-used" | "promo-expired" | "not-available" | "rate-limited" | "provider-error";
      message: string;
      status?: number;
    };

export type AxisSportsFeedResult = {
  ok: true;
  leagues: AxisSportsLeague[];
  live: AxisSportsMatch[];
  fixtures: AxisSportsMatch[];
  replays: AxisSportsMatch[];
  highlights: AxisSportsMatch[];
  fetchedAt: string;
};

export type AxisSportsLivePlaybackResult =
  | {
      ok: true;
      match: AxisSportsMatch;
      liveUrl: string | null;
      previewRemaining: number | null;
      isPremium: boolean;
    }
  | {
      ok: false;
      reason: "preview-used" | "promo-expired" | "not-found" | "rate-limited" | "provider-error";
      message: string;
      status?: number;
    };

const detailPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9._-]+$/, "Invalid title path");

const matchIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-zA-Z0-9._-]+$/, "Invalid match ID");

const feedModeSchema = z.enum(["non-translated", "nigeria", "any"]).default("non-translated");

function toSafeError(err: unknown): { message: string; status: number } {
  if (err && typeof err === "object" && "status" in err && "message" in err) {
    return {
      status: Number((err as { status: unknown }).status) || 500,
      message: String((err as { message: unknown }).message) || "Unable to reach catalog service.",
    };
  }
  return {
    status: 500,
    message: err instanceof Error ? err.message : "Unable to reach catalog service.",
  };
}

async function assertNonTranslatedAccess(contextLabel: string): Promise<void> {
  const { assertProviderAccessForCurrentRequest } = await import("./content-preference.server");
  await assertProviderAccessForCurrentRequest("non_translated", { contextLabel });
}

export const fetchAxisHomeFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<{ ok: true; data: AxisHomeResponse } | { ok: false; error: string; status: number }> => {
    if (HIDE_AXIS_MOVIES) {
      return {
        ok: true,
        data: { bannerCount: 0, banners: [], sections: [], hasSportLive: false },
      };
    }
    try {
      await assertNonTranslatedAccess("fetchAxisHomeFn");
      const [axis, { filterPublishedAxisSubjects, getUnpublishedMoviesSnapshot }] =
        await Promise.all([
          import("./yocinema-axis.server"),
          import("./unpublished-movies.server"),
        ]);
      const [rawData, unpublished] = await Promise.all([
        axis.getAxisHome(),
        getUnpublishedMoviesSnapshot(),
      ]);
      const banners = filterPublishedAxisSubjects(rawData.banners, unpublished);
      const sections = rawData.sections.map((sec) => ({
        ...sec,
        items: filterPublishedAxisSubjects(sec.items, unpublished),
      }));
      return {
        ok: true,
        data: {
          ...rawData,
          banners,
          bannerCount: banners.length,
          sections,
        },
      };
    } catch (err) {
      const e = toSafeError(err);
      return { ok: false, error: e.message, status: e.status };
    }
  },
);

export const fetchAxisFiltersFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<{ ok: true; data: AxisBrowseFilters } | { ok: false; error: string }> => {
    if (HIDE_AXIS_MOVIES) {
      return {
        ok: true,
        data: { genres: [], countries: [], years: [], sortOptions: ["Hottest", "Latest", "Rating"] },
      };
    }
    try {
      await assertNonTranslatedAccess("fetchAxisFiltersFn");
      const axis = await import("./yocinema-axis.server");
      const data = await axis.getAxisFilters();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: toSafeError(err).message };
    }
  },
);

const trendingInput = z
  .object({
    limit: z.number().int().min(1).max(60).optional(),
    feedMode: feedModeSchema.optional(),
  })
  .strict();

export const fetchAxisTrendingFn = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => trendingInput.parse(d ?? {}))
  .handler(async ({ data }): Promise<{ ok: true; items: AxisSubject[] } | { ok: false; error: string }> => {
    if (HIDE_AXIS_MOVIES) {
      return { ok: true, items: [] };
    }
    try {
      await assertNonTranslatedAccess("fetchAxisTrendingFn");
      const [axis, { filterPublishedAxisSubjects, getUnpublishedMoviesSnapshot }] =
        await Promise.all([
          import("./yocinema-axis.server"),
          import("./unpublished-movies.server"),
        ]);
      const countryFilter = data.feedMode === "nigeria" ? "Nigeria" : null;
      const [rawItems, unpublished] = await Promise.all([
        axis.getAxisTrending(data.limit ?? 30, countryFilter),
        getUnpublishedMoviesSnapshot(),
      ]);
      const items = filterPublishedAxisSubjects(rawItems, unpublished);
      return { ok: true, items };
    } catch (err) {
      return { ok: false, error: toSafeError(err).message };
    }
  });

const browseInput = z
  .object({
    type: z.enum(["movie", "tv", "animation", "all"]).optional(),
    genre: z.string().trim().max(80).optional(),
    country: z.string().trim().max(80).optional(),
    year: z.string().trim().max(16).optional(),
    sort: z.enum(["Latest", "Hottest", "ForYou", "Rating"]).optional(),
    query: z.string().trim().max(300).optional(),
    rankingId: z.string().trim().max(120).optional(),
    page: z.number().int().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    feedMode: feedModeSchema.optional(),
  })
  .strict();

export const fetchAxisBrowseFn = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => browseInput.parse(d ?? {}))
  .handler(
    async ({ data }): Promise<{ ok: true; data: AxisBrowseResponse } | { ok: false; error: string; status: number }> => {
      if (HIDE_AXIS_MOVIES) {
        return {
          ok: true,
          data: {
            page: data.page ?? 1,
            count: 0,
            hasMore: false,
            results: [],
          },
        };
      }
      try {
        await assertNonTranslatedAccess("fetchAxisBrowseFn");
        const [axis, { filterPublishedAxisSubjects, getUnpublishedMoviesSnapshot }] =
          await Promise.all([
            import("./yocinema-axis.server"),
            import("./unpublished-movies.server"),
          ]);
        const [res, unpublished] = await Promise.all([
          axis.browseAxis(data),
          getUnpublishedMoviesSnapshot(),
        ]);
        const results = filterPublishedAxisSubjects(res.results, unpublished);
        return { ok: true, data: { ...res, results, count: results.length } };
      } catch (err) {
        const e = toSafeError(err);
        return { ok: false, error: e.message, status: e.status };
      }
    },
  );

const searchInput = z
  .object({
    q: z.string().trim().min(1).max(160),
    limit: z.number().int().min(1).max(50).optional(),
    feedMode: feedModeSchema.optional(),
  })
  .strict();

export const fetchAxisSearchFn = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => searchInput.parse(d))
  .handler(
    async ({ data }): Promise<
      | { ok: true; query: string; count: number; total: number; results: AxisSubject[] }
      | { ok: false; error: string; status: number }
    > => {
      if (HIDE_AXIS_MOVIES) {
        return { ok: true, query: data.q, count: 0, total: 0, results: [] };
      }
      try {
        await assertNonTranslatedAccess("fetchAxisSearchFn");
        const { checkRateLimit, getClientIpAddress } = await import("./rate-limit.server");
        const { getRequest } = await import("@tanstack/react-start/server");
        const req = getRequest();
        const ip = getClientIpAddress(req);
        const rl = await checkRateLimit("search", `axis_search:${ip}`);
        if (!rl.allowed) {
          return { ok: false, error: "Too many search requests. Please wait a moment.", status: 429 };
        }
        const [axis, { filterPublishedAxisSubjects, getUnpublishedMoviesSnapshot }] =
          await Promise.all([
            import("./yocinema-axis.server"),
            import("./unpublished-movies.server"),
          ]);
        const [res, unpublished] = await Promise.all([
          axis.searchAxis(data),
          getUnpublishedMoviesSnapshot(),
        ]);
        const results = filterPublishedAxisSubjects(res.results, unpublished);
        return { ok: true, ...res, results, count: results.length };
      } catch (err) {
        const e = toSafeError(err);
        return { ok: false, error: e.message, status: e.status };
      }
    },
  );

const suggestInput = z
  .object({
    q: z.string().trim().min(1).max(120),
    limit: z.number().int().min(1).max(25).optional(),
  })
  .strict();

export const fetchAxisSuggestFn = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => suggestInput.parse(d))
  .handler(async ({ data }): Promise<{ ok: true; suggestions: AxisSearchSuggestion[] }> => {
    if (HIDE_AXIS_MOVIES) return { ok: true, suggestions: [] };
    try {
      await assertNonTranslatedAccess("fetchAxisSuggestFn");
      const { checkRateLimit, getClientIpAddress } = await import("./rate-limit.server");
      const { getRequest } = await import("@tanstack/react-start/server");
      const req = getRequest();
      const ip = getClientIpAddress(req);
      const rl = await checkRateLimit("search", `axis_suggest:${ip}`);
      if (!rl.allowed) {
        return { ok: true, suggestions: [] };
      }
      const axis = await import("./yocinema-axis.server");
      const suggestions = await axis.suggestAxis(data.q, data.limit ?? 10);
      return { ok: true, suggestions };
    } catch {
      return { ok: true, suggestions: [] };
    }
  });

const detailsInput = z
  .object({
    detailPath: detailPathSchema,
  })
  .strict();

export const fetchAxisTitleDetailsFn = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => detailsInput.parse(d))
  .handler(
    async ({ data }): Promise<
      | {
          ok: true;
          details: AxisTitleDetails;
          seasons: AxisSeasonsResponse | null;
          moreLikeThis: AxisSubject[];
        }
      | { ok: false; error: string; status: number }
    > => {
      if (HIDE_AXIS_MOVIES) {
        return {
          ok: false,
          error: "This title is not currently available.",
          status: 404,
        };
      }
      try {
        await assertNonTranslatedAccess("fetchAxisTitleDetailsFn");
        const [
          axis,
          { filterPublishedAxisSubjects, getUnpublishedMoviesSnapshot, isAxisTitleUnpublished },
        ] = await Promise.all([
          import("./yocinema-axis.server"),
          import("./unpublished-movies.server"),
        ]);
        const [unpublished, details] = await Promise.all([
          getUnpublishedMoviesSnapshot(),
          axis.getAxisDetails(data.detailPath),
        ]);
        if (
          isAxisTitleUnpublished(data.detailPath, unpublished) ||
          isAxisTitleUnpublished(details.detailPath, unpublished)
        ) {
          return {
            ok: false,
            error: "This title is not currently available.",
            status: 404,
          };
        }
        const isTv = details.type === "tv";
        const firstGenre = details.genre
          .split(",")
          .map((g) => g.trim())
          .find(Boolean);
        const isNigeria = details.country.trim().toLowerCase() === "nigeria";

        const relatedPromise = axis
          .browseAxis({
            ...(details.country ? { country: details.country } : {}),
            ...(firstGenre ? { genre: firstGenre } : {}),
            sort: "Hottest",
            limit: 18,
            feedMode: isNigeria ? "nigeria" : "non-translated",
          })
          .catch(() => null);

        // Cap related-titles wait at 1.2s so slow recommendations never delay opening the movie page
        const boundedRelated = Promise.race([
          relatedPromise,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_200)),
        ]);

        const [seasons, relatedRes] = await Promise.all([
          isTv ? axis.getAxisSeasons(data.detailPath).catch(() => null) : Promise.resolve(null),
          boundedRelated,
        ]);

        const moreLikeThis = filterPublishedAxisSubjects(relatedRes?.results ?? [], unpublished)
          .filter((item) => item.detailPath !== details.detailPath)
          .slice(0, 15);

        return { ok: true, details, seasons, moreLikeThis };
      } catch (err) {
        const e = toSafeError(err);
        return { ok: false, error: e.message, status: e.status };
      }
    },
  );

const warmAxisInput = z
  .object({
    detailPath: detailPathSchema,
    type: z.enum(["movie", "tv"]),
    season: z.number().int().min(1).max(100).optional(),
    episode: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

/**
 * Public, read-only stream pre-warmer for Non-Translated / Nollywood detail pages.
 * Populates the server-side Axis stream cache and returns ONLY a safe HTTPS preconnect origin
 * (never exposes playable URLs or starts free-preview timers).
 */
export const warmAxisStreamFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => warmAxisInput.parse(d))
  .handler(async ({ data, context }): Promise<{ ok: boolean; preconnectOrigin: string | null }> => {
    if (HIDE_AXIS_MOVIES) return { ok: false, preconnectOrigin: null };
    try {
      await assertNonTranslatedAccess("warmAxisStreamFn");
      const { checkRateLimit, getClientIpAddress } = await import("./rate-limit.server");
      const { getRequest } = await import("@tanstack/react-start/server");
      const req = getRequest();
      const ip = getClientIpAddress(req);
      const rl = await checkRateLimit("general_api", `axis_warm:${context.userId}:${ip}`);
      if (!rl.allowed) {
        return { ok: false, preconnectOrigin: null };
      }
      const safeSeason =
        typeof data.season === "number" ? Math.min(100, Math.max(1, Math.floor(data.season))) : undefined;
      const safeEpisode =
        typeof data.episode === "number" ? Math.min(1000, Math.max(1, Math.floor(data.episode))) : undefined;
      const [axis, { getUnpublishedMoviesSnapshot, isAxisTitleUnpublished }] = await Promise.all([
        import("./yocinema-axis.server"),
        import("./unpublished-movies.server"),
      ]);
      const unpublished = await getUnpublishedMoviesSnapshot();
      if (isAxisTitleUnpublished(data.detailPath, unpublished)) {
        return { ok: false, preconnectOrigin: null };
      }
      const stream = await axis.getAxisStream({
        detailPath: data.detailPath,
        type: data.type,
        season: safeSeason,
        episode: safeEpisode,
      });
      const { best } = axis.pickPlayableQualities(stream);
      let preconnectOrigin: string | null = null;
      if (best?.url) {
        try {
          const parsed = new URL(best.url);
          if (parsed.protocol === "https:") {
            preconnectOrigin = parsed.origin;
          }
        } catch {
          preconnectOrigin = null;
        }
      }
      return { ok: Boolean(best?.url), preconnectOrigin };
    } catch {
      return { ok: false, preconnectOrigin: null };
    }
  });

const playbackInput = z
  .object({
    detailPath: detailPathSchema,
    type: z.enum(["movie", "tv"]),
    season: z.number().int().min(1).max(100).optional(),
    episode: z.number().int().min(1).max(1000).optional(),
    forceRefresh: z.boolean().optional(),
  })
  .strict();

export const getAxisPlaybackStreamFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => playbackInput.parse(d))
  .handler(async ({ data, context }): Promise<AxisPlaybackResult> => {
    if (HIDE_AXIS_MOVIES) {
      return {
        ok: false,
        reason: "not-available",
        message: "This title is not currently available.",
      };
    }
    const streamStartedAt = Date.now();
    const [
      { assertProviderAccessForUserId },
      { supabaseAdmin },
      {
        verifyActiveSubscription,
        getRemainingPreviewSeconds,
        peekCachedActiveSubscription,
      },
      axis,
    ] = await Promise.all([
      import("./content-preference.server"),
      import("@/integrations/supabase/client.server"),
      import("./access.server"),
      import("./yocinema-axis.server"),
    ]);

    // Kick off subscription, preview, unpublished, provider-preference, and stream resolution
    // in parallel; access checks are still enforced before returning any playable URL.
    const cachedAccess = peekCachedActiveSubscription(context.userId);
    const verificationPromise = cachedAccess
      ? Promise.resolve(cachedAccess)
      : verifyActiveSubscription(supabaseAdmin, context.userId);
    const previewPromise = cachedAccess?.hasUnlimitedAccess
      ? Promise.resolve(0)
      : getRemainingPreviewSeconds(supabaseAdmin, context.userId);
    const unpublishedPromise =
      cachedAccess?.reason === "admin"
        ? Promise.resolve(null)
        : import("./unpublished-movies.server").then((m) => m.getUnpublishedMoviesSnapshot());
    const providerAccessPromise = assertProviderAccessForUserId(context.userId, "non_translated", {
      requireChosen: true,
      contextLabel: "getAxisPlaybackStreamFn",
    })
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => ({ ok: false as const, error }));
    const streamPromise = axis
      .getAxisStream({
        detailPath: data.detailPath,
        type: data.type,
        season: data.season,
        episode: data.episode,
        forceRefresh: data.forceRefresh,
      })
      .then((value) => ({ ok: true as const, value }))
      .catch((error: unknown) => ({ ok: false as const, error }));

    const [providerOutcome, verification, rawPreviewRemaining, streamOutcome, unpublishedSnap] =
      await Promise.all([
        providerAccessPromise,
        verificationPromise,
        previewPromise,
        streamPromise,
        unpublishedPromise,
      ]);

    if (!providerOutcome.ok) {
      const e = toSafeError(providerOutcome.error);
      return {
        ok: false,
        reason: "provider-error",
        message: e.message,
        status: e.status,
      };
    }

    const isAdmin = verification.reason === "admin";
    if (!isAdmin && unpublishedSnap) {
      const { isAxisTitleUnpublished } = await import("./unpublished-movies.server");
      if (isAxisTitleUnpublished(data.detailPath, unpublishedSnap)) {
        return {
          ok: false,
          reason: "not-available",
          message: "This title is not currently available.",
          status: 404,
        };
      }
    }

    const isPremium = verification.hasUnlimitedAccess;
    let previewRemaining = isPremium ? null : rawPreviewRemaining;

    if (!isPremium && verification.reason === "promo-expired") {
      return {
        ok: false,
        reason: "promo-expired",
        message: "Your promotional access has ended. Subscribe to keep watching.",
      };
    }

    if (!isPremium && (previewRemaining ?? 0) <= 0) {
      return {
        ok: false,
        reason: "preview-used",
        message: "Your free preview has ended. Subscribe for unlimited streaming.",
      };
    }

    if (!isPremium) {
      const { recordPreviewStreamIssued } = await import("./access.server");
      previewRemaining = await recordPreviewStreamIssued(supabaseAdmin, context.userId);
      if (previewRemaining <= 0) {
        return {
          ok: false,
          reason: "preview-used",
          message: "Your free preview has ended. Subscribe for unlimited streaming.",
        };
      }
    }

    if (!streamOutcome.ok) {
      const e = toSafeError(streamOutcome.error);
      return {
        ok: false,
        reason: e.status === 429 ? "rate-limited" : e.status === 404 ? "not-available" : "provider-error",
        message: e.message,
        status: e.status,
      };
    }

    try {
      const stream = streamOutcome.value;
      const { qualities, best } = axis.pickPlayableQualities(stream);
      if (!best || !best.url) {
        return {
          ok: false,
          reason: "not-available",
          message:
            "This Originals title has no video link from our upstream provider right now. Please try again shortly or switch to Translated Movies.",
        };
      }

      const { sanitizeDownloadFilename, signDownloadTicket } = await import("./download.server");
      const ticketExp = Math.floor(Date.now() / 1000) + 60 * 60 * 6;
      const buildQualityDownloadUrl = (q: (typeof qualities)[number]): string | null => {
        if (!isPremium) return null;
        const rawCandidate = (q.downloadUrl ?? q.url ?? "").trim();
        if (!rawCandidate || /\.m3u8(?:$|\?)/i.test(rawCandidate)) return null;
        const epTag =
          data.type === "tv" && (stream.season ?? data.season) && (stream.episode ?? data.episode)
            ? ` S${stream.season ?? data.season}E${stream.episode ?? data.episode}`
            : "";
        const resTag = q.resolution > 0 ? ` ${q.resolution}p` : "";
        const filename = sanitizeDownloadFilename(`${stream.title || data.detailPath}${epTag}${resTag}`);
        const ticket = signDownloadTicket({
          userId: context.userId,
          axisDetailPath: stream.detailPath || data.detailPath,
          axisType: data.type,
          ...(stream.season ?? data.season ? { axisSeason: stream.season ?? data.season } : {}),
          ...(stream.episode ?? data.episode ? { axisEpisode: stream.episode ?? data.episode } : {}),
          ...(q.resolution > 0 ? { axisResolution: q.resolution } : {}),
          filename,
          exp: ticketExp,
        });
        return `/api/download?ticket=${encodeURIComponent(ticket)}&attachment=1`;
      };

      return {
        ok: true,
        title: stream.title,
        detailPath: stream.detailPath,
        type: data.type,
        ...(stream.season != null ? { season: stream.season } : {}),
        ...(stream.episode != null ? { episode: stream.episode } : {}),
        ...(stream.available_seasons ? { availableSeasons: stream.available_seasons } : {}),
        qualities: qualities.map((q) => ({
          resolution: q.resolution,
          label:
            q.resolution >= 2160
              ? `${q.resolution}p 4K`
              : q.resolution >= 720
                ? `${q.resolution}p HD`
                : q.resolution > 0
                  ? `${q.resolution}p`
                  : "Standard",
          sizeMb: q.size_mb,
          durationSec: q.duration_sec,
          codec: q.codec,
          url: q.url,
          // Always serve downloads via same-origin /api/download attachment route so browsers save the real .mp4 file
          downloadUrl: buildQualityDownloadUrl(q),
        })),
        url: best.url,
        previewRemaining,
        isPremium,
        resolveMs: Math.max(0, Date.now() - streamStartedAt),
      };
    } catch (err) {
      const e = toSafeError(err);
      return {
        ok: false,
        reason: e.status === 429 ? "rate-limited" : e.status === 404 ? "not-available" : "provider-error",
        message: e.message,
        status: e.status,
      };
    }
  });

const captionsInput = z
  .object({
    detailPath: detailPathSchema,
    season: z.number().int().min(1).max(100).optional(),
    episode: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

export const getAxisCaptionsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => captionsInput.parse(d))
  .handler(
    async ({
      data,
      context,
    }): Promise<{ ok: true; captions: AxisClientCaption[]; retryAfterMs?: number }> => {
      if (HIDE_AXIS_MOVIES) return { ok: true, captions: [] };
      try {
        const { assertProviderAccessForUserId } = await import("./content-preference.server");
        await assertProviderAccessForUserId(context.userId, "non_translated", {
          requireChosen: true,
          contextLabel: "getAxisCaptionsFn",
        });
        const axis = await import("./yocinema-axis.server");
        const res = await axis.getAxisCaptions(data);
        return {
          ok: true,
          captions: res.captions.map((c) => ({
            id: c.id,
            lan: c.lan,
            lanName: c.lanName,
            vttUrl: `/api/yocinema-axis/subtitle?url=${encodeURIComponent(c.url)}`,
            delay: c.delay,
            isDefault: c.isDefault,
          })),
        };
      } catch (err) {
        // Guide: never block playback on captions; if captions return 404 ("No playable video id found"),
        // signal client to retry after 2–3 minutes.
        const status =
          err && typeof err === "object" && "status" in err
            ? Number((err as { status: unknown }).status)
            : 0;
        if (status === 404) {
          return { ok: true, captions: [], retryAfterMs: 150_000 };
        }
        return { ok: true, captions: [] };
      }
    },
  );

// ============================================================================
// Sports Server Functions
// ============================================================================

const sportsFeedInput = z
  .object({
    leagueId: z.string().trim().max(80).optional(),
    days: z.number().int().min(1).max(14).optional(),
  })
  .strict();

export const fetchAxisSportsFeedFn = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => sportsFeedInput.parse(d ?? {}))
  .handler(
    async ({ data }): Promise<AxisSportsFeedResult | { ok: false; error: string; status: number }> => {
      try {
        await assertNonTranslatedAccess("fetchAxisSportsFeedFn");
        const axis = await import("./yocinema-axis.server");
        const [leaguesRes, liveRes, scheduleRes, mediaRes] = await Promise.allSettled([
          axis.getAxisSportsLeagues(),
          axis.getAxisSportsLiveAll(data.leagueId || undefined),
          axis.getAxisSportsSchedule({ leagueId: data.leagueId || undefined, limit: 60 }),
          axis.getAxisSportsMedia({ days: data.days ?? 3, limit: 40 }),
        ]);

        // If every single call failed, surface the error
        if (
          leaguesRes.status === "rejected" &&
          liveRes.status === "rejected" &&
          scheduleRes.status === "rejected" &&
          mediaRes.status === "rejected"
        ) {
          const e = toSafeError(liveRes.reason);
          return { ok: false, error: e.message, status: e.status };
        }

        const leagues = leaguesRes.status === "fulfilled" ? leaguesRes.value : [];
        const live = liveRes.status === "fulfilled" ? liveRes.value : [];
        const schedule = scheduleRes.status === "fulfilled" ? scheduleRes.value : [];
        const media = mediaRes.status === "fulfilled" ? mediaRes.value : [];

        // Official app rules:
        // Fixtures: only status == scheduled, sorted by kickoff
        const fixtures = schedule
          .filter((m) => m.status === "scheduled")
          .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

        // Filter media by leagueId if selected
        const filteredMedia = data.leagueId
          ? media.filter((m) => m.leagueId === data.leagueId)
          : media;

        // Replays: finished with a replay; Highlights: has highlights, excluded if already shown under Replays
        const replays = filteredMedia.filter((m) => m.status === "finished" && m.replay.length > 0);
        const replayIds = new Set(replays.map((m) => m.id));
        const highlights = filteredMedia.filter(
          (m) => m.highlights.length > 0 && !replayIds.has(m.id),
        );

        return {
          ok: true,
          leagues,
          live,
          fixtures,
          replays,
          highlights,
          fetchedAt: new Date().toISOString(),
        };
      } catch (err) {
        const e = toSafeError(err);
        return { ok: false, error: e.message, status: e.status };
      }
    },
  );

const sportsEventInput = z
  .object({
    matchId: matchIdSchema,
    forceRefresh: z.boolean().optional(),
  })
  .strict();

/** Public match details (strips liveStream.url so live video playback always requires auth/entitlement). */
export const fetchAxisSportsEventPublicFn = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) => sportsEventInput.parse(d))
  .handler(
    async ({ data }): Promise<
      { ok: true; match: AxisSportsMatch } | { ok: false; error: string; status: number }
    > => {
      try {
        await assertNonTranslatedAccess("fetchAxisSportsEventPublicFn");
        const axis = await import("./yocinema-axis.server");
        const match = await axis.getAxisSportsEvent(data.matchId);
        if (!match) {
          return { ok: false, error: "Match not found.", status: 404 };
        }
        return {
          ok: true,
          match: {
            ...match,
            liveStream: {
              ...match.liveStream,
              url: null,
            },
          },
        };
      } catch (err) {
        const e = toSafeError(err);
        return { ok: false, error: e.message, status: e.status };
      }
    },
  );

/** Authenticated live sports stream resolver (polled every 30s while match is live). */
export const getAxisSportsLivePlaybackFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => sportsEventInput.parse(d))
  .handler(async ({ data, context }): Promise<AxisSportsLivePlaybackResult> => {
    try {
      const { assertProviderAccessForUserId } = await import("./content-preference.server");
      await assertProviderAccessForUserId(context.userId, "non_translated", {
        requireChosen: true,
        contextLabel: "getAxisSportsLivePlaybackFn",
      });
    } catch (err) {
      const e = toSafeError(err);
      return {
        ok: false,
        reason: "provider-error",
        message: e.message,
        status: e.status,
      };
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { verifyActiveSubscription, getRemainingPreviewSeconds } = await import("./access.server");

    const [verification, rawPreviewRemaining] = await Promise.all([
      verifyActiveSubscription(supabaseAdmin, context.userId),
      getRemainingPreviewSeconds(supabaseAdmin, context.userId),
    ]);

    const isPremium = verification.hasUnlimitedAccess;
    const previewRemaining = isPremium ? null : rawPreviewRemaining;

    if (!isPremium && verification.reason === "promo-expired") {
      return {
        ok: false,
        reason: "promo-expired",
        message: "Your promotional access has ended. Subscribe to watch live sports.",
      };
    }

    if (!isPremium && (previewRemaining ?? 0) <= 0) {
      return {
        ok: false,
        reason: "preview-used",
        message: "Your free preview has ended. Subscribe to watch live sports.",
      };
    }

    try {
      const axis = await import("./yocinema-axis.server");
      const match = await axis.getAxisSportsEvent(data.matchId, {
        forceRefresh: data.forceRefresh,
        liveRefresh: true,
      });
      if (!match) {
        return { ok: false, reason: "not-found", message: "Match not found.", status: 404 };
      }
      return {
        ok: true,
        match,
        liveUrl: match.status === "live" ? match.liveStream.url ?? null : null,
        previewRemaining,
        isPremium,
      };
    } catch (err) {
      const e = toSafeError(err);
      return {
        ok: false,
        reason: e.status === 429 ? "rate-limited" : e.status === 404 ? "not-found" : "provider-error",
        message: e.message,
        status: e.status,
      };
    }
  });

// ============================================================================
// Admin Panel Server Functions (Non-Translated / Axis API)
// ============================================================================

export const getAxisAdminDashboardFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<AxisAdminDashboardData> => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const axis = await import("./yocinema-axis.server");
    return axis.getAxisAdminDashboard({ freshProbe: false });
  });

export const testAxisAdminEndpointsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<AxisAdminDashboardData> => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const axis = await import("./yocinema-axis.server");
    return axis.getAxisAdminDashboard({ freshProbe: true });
  });

export const clearAxisAdminCacheFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<{ ok: true; cache: AxisAdminCacheStats }> => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const axis = await import("./yocinema-axis.server");
    const cache = axis.clearAxisCaches();
    return { ok: true, cache };
  });
