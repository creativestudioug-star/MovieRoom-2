import { describe, expect, it } from "vitest";
import {
  AXIS_CACHE_TTLS,
  cleanAxisFeed,
  friendlyAxisErrorMessage,
  getAxisCatalog,
  isAllowedAxisMediaUrl,
  isNigerianSubject,
  isPlayableSubject,
  normalizeAxisSubject,
  parseAxisErrorPayload,
  pickPlayableQualities,
  sanitizeAxisHttpUrl,
  srtToVtt,
  type AxisStreamResponse,
} from "./yocinema-axis.server";

describe("YoCinema Non-Translated, Nigerian & Sports (Axis) API helpers", () => {
  it("separates non-translated and Nigerian feeds and filters unplayable items", () => {
    const rawItems = [
      normalizeAxisSubject({
        title: "Oppenheimer",
        subjectId: "1",
        subjectType: 1,
        type: "movie",
        detailPath: "oppenheimer-abc",
        countryName: "United States",
        imdbRatingValue: "8.3",
        hasResource: true,
      }),
      normalizeAxisSubject({
        title: "A Tribe Called Judah",
        subjectId: "2",
        subjectType: 1,
        type: "movie",
        detailPath: "tribe-judah-ng",
        country: "Nigeria",
        imdbRating: "7.5",
        hasResource: true,
      }),
      normalizeAxisSubject({
        title: "Coming Soon Title",
        subjectId: "3",
        subjectType: 1,
        type: "movie",
        detailPath: "coming-soon-1",
        country: "United Kingdom",
        hasResource: false,
      }),
      normalizeAxisSubject({
        title: "Lagos Drama",
        subjectId: "4",
        subjectType: 2,
        type: "tv",
        detailPath: "lagos-drama-tv",
        countryName: "nigeria",
        hasResource: true,
      }),
    ].filter((x): x is NonNullable<typeof x> => Boolean(x));

    expect(rawItems).toHaveLength(4);
    expect(isNigerianSubject(rawItems[1]!)).toBe(true);
    expect(isPlayableSubject(rawItems[2]!)).toBe(false);

    const nonTranslated = cleanAxisFeed(rawItems, null);
    expect(nonTranslated.map((i) => i.detailPath)).toEqual(["oppenheimer-abc"]);

    const nigerian = cleanAxisFeed(rawItems, "Nigeria");
    expect(nigerian.map((i) => i.detailPath)).toEqual(["tribe-judah-ng", "lagos-drama-tv"]);
  });

  it("picks free qualities sorted descending and falls back to best_free", () => {
    const stream: AxisStreamResponse = {
      title: "Test Movie",
      detailPath: "test-1",
      qualities: [
        {
          resolution: 2160,
          size_mb: 4000,
          duration_sec: 7200,
          codec: "h265",
          vipLocked: true,
          url: "https://stream.yocinema.dpdns.org/m/vip",
          downloadUrl: null,
        },
        {
          resolution: 480,
          size_mb: 600,
          duration_sec: 7200,
          codec: "h264",
          vipLocked: false,
          url: "https://stream.yocinema.dpdns.org/m/480",
          downloadUrl: "https://stream.yocinema.dpdns.org/m/480d",
        },
        {
          resolution: 1080,
          size_mb: 2100,
          duration_sec: 7200,
          codec: "h264",
          vipLocked: false,
          url: "https://stream.yocinema.dpdns.org/m/1080",
          downloadUrl: "https://stream.yocinema.dpdns.org/m/1080d",
        },
      ],
      best_free: null,
    };

    const picked = pickPlayableQualities(stream);
    expect(picked.qualities.map((q) => q.resolution)).toEqual([1080, 480]);
    expect(picked.best?.resolution).toBe(1080);

    const fallbackOnly = pickPlayableQualities({
      ...stream,
      qualities: [stream.qualities[0]!],
      best_free: {
        resolution: 720,
        size_mb: 1100,
        duration_sec: 7200,
        codec: "h264",
        vipLocked: false,
        url: "https://stream.yocinema.dpdns.org/m/720",
        downloadUrl: null,
      },
    });
    expect(fallbackOnly.best?.resolution).toBe(720);
  });

  it("converts SRT subtitles to browser-compatible WebVTT", () => {
    const srt = "\uFEFF1\r\n00:00:01,250 --> 00:00:04,500\r\nHello world!\r\n\r\n2\r\n00:00:05,000 --> 00:00:07,000\r\nSecond line";
    const vtt = srtToVtt(srt);
    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt).toContain("00:00:01.250 --> 00:00:04.500");
    expect(vtt).not.toContain("\r");
  });

  it("enforces strict HTTPS media URL allowlist and blocks SSRF/XSS vectors", () => {
    expect(isAllowedAxisMediaUrl("https://edge.jeliostarrdev.qzz.io/m/sub123")).toBe(true);
    expect(isAllowedAxisMediaUrl("https://cdn.yocinema.dpdns.org/m/img123")).toBe(true);
    expect(isAllowedAxisMediaUrl("http://edge.jeliostarrdev.qzz.io/m/sub123")).toBe(false);
    expect(isAllowedAxisMediaUrl("https://127.0.0.1/secret")).toBe(false);
    expect(isAllowedAxisMediaUrl("https://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isAllowedAxisMediaUrl("https://evil.example.com/sub.srt")).toBe(false);
    expect(sanitizeAxisHttpUrl("javascript:alert(1)")).toBe("");
    expect(sanitizeAxisHttpUrl("data:text/html,<script>alert(1)</script>")).toBe("");
  });

  it("defensively parses API errors, maps status codes cleanly, and never exposes provider names", () => {
    expect(parseAxisErrorPayload({ error: "API key required", code: "KEY_REQUIRED" }, 401)).toEqual({
      message: "API key required",
      code: "KEY_REQUIRED",
    });
    expect(parseAxisErrorPayload({ data: { message: "Nested error" } }, 500)).toEqual({
      message: "Nested error",
    });

    const cases = [
      friendlyAxisErrorMessage(401, "API key required"),
      friendlyAxisErrorMessage(403, "not enabled for movies-demo access"),
      friendlyAxisErrorMessage(403, "key revoked"),
      friendlyAxisErrorMessage(410, "Link expired"),
      friendlyAxisErrorMessage(429, "Rate limit"),
      friendlyAxisErrorMessage(503, "Verification busy"),
      friendlyAxisErrorMessage(502, "Bad gateway"),
      friendlyAxisErrorMessage(500, ""),
    ];
    for (const msg of cases) {
      expect(msg.toLowerCase()).not.toContain("yocinema");
      expect(msg.toLowerCase()).not.toContain("rivestream");
      expect(msg.toLowerCase()).not.toContain("jeliostarr");
    }
    expect(friendlyAxisErrorMessage(429, "Rate limit").toLowerCase()).toContain("daily");
    expect(friendlyAxisErrorMessage(410, "Link expired").toLowerCase()).toContain("expired");
  });

  it("serves Non-Translated home, Nollywood browse, filters, and Sports endpoints cleanly and clears caches", async () => {
    const {
      clearAxisCaches,
      getAxisAdminDashboard,
      getAxisHome,
      getAxisSportsLeagues,
      isAxisSportsPath,
    } = await import("./yocinema-axis.server");
    const origFetch = globalThis.fetch;
    const origKey = process.env["YOCINEMA_AXIS_API_KEY"];
    process.env["YOCINEMA_AXIS_API_KEY"] = "axis-test-key";

    try {
      expect(isAxisSportsPath("/api/sports/leagues")).toBe(true);
      expect(isAxisSportsPath("/api/sports/live?limit=50")).toBe(true);
      expect(isAxisSportsPath("/api/sports/schedule?limit=60")).toBe(true);
      expect(isAxisSportsPath("/api/sports/media?days=3")).toBe(true);
      expect(isAxisSportsPath("/api/sports/events/match-1")).toBe(true);
      expect(isAxisSportsPath("/api/home")).toBe(false);
      expect(isAxisSportsPath("/api/browse?country=Nigeria")).toBe(false);
      expect(isAxisSportsPath("/api/movie/oppenheimer-abc")).toBe(false);

      clearAxisCaches();
      globalThis.fetch = (async (url: RequestInfo | URL) => {
        const u = String(url);
        if (u.endsWith("/api/home")) {
          return new Response(
            JSON.stringify({
              bannerCount: 1,
              banners: [
                {
                  title: "Oppenheimer",
                  subjectId: "101",
                  subjectType: 1,
                  type: "movie",
                  detailPath: "oppenheimer-abc",
                  countryName: "United States",
                  hasResource: true,
                  cover: "https://cdn.yocinema.dpdns.org/m/opp",
                },
              ],
              sections: [
                {
                  type: "subjects",
                  title: "Trending Now",
                  items: [
                    {
                      title: "Oppenheimer",
                      subjectId: "101",
                      subjectType: 1,
                      type: "movie",
                      detailPath: "oppenheimer-abc",
                      countryName: "United States",
                      hasResource: true,
                    },
                    {
                      title: "Lagos Story",
                      subjectId: "102",
                      subjectType: 1,
                      type: "movie",
                      detailPath: "lagos-story-ng",
                      countryName: "Nigeria",
                      hasResource: true,
                    },
                  ],
                },
                {
                  type: "subjects",
                  title: "Top Nollywood",
                  items: [],
                },
                {
                  type: "appointment",
                  title: "Coming Soon",
                  items: [],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("/api/browse?filters=true")) {
          return new Response(
            JSON.stringify({
              genres: ["Action", "Drama"],
              countries: ["United States", "Nigeria"],
              years: ["2026", "2025"],
              sortOptions: ["Hottest", "Latest"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("/api/browse")) {
          return new Response(
            JSON.stringify({
              page: 1,
              count: 1,
              results: [
                {
                  title: "A Tribe Called Judah",
                  subjectId: "201",
                  subjectType: 1,
                  type: "movie",
                  detailPath: "tribe-judah-ng",
                  country: "Nigeria",
                  hasResource: true,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.endsWith("/api/sports/leagues")) {
          return new Response(
            JSON.stringify({ items: [{ id: "epl", name: "Premier League" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("/api/sports/live")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: "m-1",
                  league: "Premier League",
                  status: "live",
                  startTime: "2026-12-10T18:00:00Z",
                  teams: {
                    home: { name: "Arsenal", score: 2 },
                    away: { name: "Chelsea", score: 1 },
                  },
                  liveStream: { available: true, url: "https://cdn.yocinema.dpdns.org/live.m3u8" },
                },
              ],
              hasMore: false,
              nextCursor: null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }) as unknown as typeof fetch;

      // Non-Translated home hides Nollywood & appointment sections and filters out Nigerian items
      const home = await getAxisHome();
      expect(home.banners).toHaveLength(1);
      expect(home.banners[0]!.cover).toBe(
        "/api/yocinema-axis/poster?k=s-101-cover&dp=oppenheimer-abc",
      );
      expect(home.sections).toHaveLength(1);
      expect(home.sections[0]!.items.map((i) => i.detailPath)).toEqual(["oppenheimer-abc"]);

      // Sports endpoints continue working cleanly
      const leagues = await getAxisSportsLeagues();
      expect(leagues).toEqual([{ id: "epl", name: "Premier League" }]);

      const dash = await getAxisAdminDashboard({ freshProbe: true });
      expect(dash.connection.configured).toBe(true);
      expect(dash.connection.authenticated).toBe(true);
      expect(dash.connection.keySource).toBe("YOCINEMA_AXIS_API_KEY");
      expect(dash.endpoints).toHaveLength(5);
      expect(dash.endpoints.every((e) => e.ok)).toBe(true);
      expect(dash.counts.originalsItems).toBe(1);
      expect(dash.counts.nollywoodItems).toBe(1);
      expect(dash.counts.sportsLeagues).toBe(1);
      expect(dash.counts.sportsLiveMatches).toBe(1);
      expect(dash.cache.catalog.entries).toBeGreaterThan(0);

      const afterClear = clearAxisCaches();
      expect(afterClear.catalog.entries).toBe(0);
      expect(afterClear.stream.entries).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      if (origKey === undefined) delete process.env["YOCINEMA_AXIS_API_KEY"];
      else process.env["YOCINEMA_AXIS_API_KEY"] = origKey;
    }
  });

  it("serves stable edge-cached poster proxy responses and redirects immediately once mirrored", async () => {
    const {
      registerAndRewriteAxisPosterUrl,
      resetAxisPosterMemoryForTests,
      seedAxisPosterAssetForTests,
    } = await import("./axis-db-cache.server");
    const { handleAxisPosterRequest } = await import("../routes/api/yocinema-axis/poster");
    const origFetch = globalThis.fetch;

    try {
      resetAxisPosterMemoryForTests();

      // Rejects invalid/traversal poster keys
      const badRes = await handleAxisPosterRequest(
        new Request("https://example.com/api/yocinema-axis/poster?k=../bad"),
        false,
      );
      expect(badRes.status).toBe(400);

      // Rewrites rotating upstream Axis image URL to a stable key-based proxy URL
      const stableProxyPath = registerAndRewriteAxisPosterUrl({
        subjectId: "555",
        detailPath: "dune-part-two",
        kind: "cover",
        rawUrl: "https://cdn.yocinema.dpdns.org/m/rotating-token-xyz",
      });
      expect(stableProxyPath).toBe("/api/yocinema-axis/poster?k=s-555-cover&dp=dune-part-two");

      // Proxies upstream image bytes with 7d browser / 30d edge CDN caching
      const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      globalThis.fetch = (async () =>
        new Response(fakeJpeg, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        })) as unknown as typeof fetch;

      const proxyRes = await handleAxisPosterRequest(
        new Request(`https://example.com${stableProxyPath}`),
        false,
      );
      expect(proxyRes.status).toBe(200);
      expect(proxyRes.headers.get("content-type")).toBe("image/jpeg");
      expect(proxyRes.headers.get("cache-control")).toContain("s-maxage=2592000");
      expect(proxyRes.headers.get("cdn-cache-control")).toContain("max-age=2592000");
      const etag = proxyRes.headers.get("etag");
      expect(etag).toBeTruthy();

      // Conditional ETag revalidation returns 304 without upstream fetch
      const notModifiedRes = await handleAxisPosterRequest(
        new Request(`https://example.com${stableProxyPath}`, {
          headers: { "if-none-match": etag! },
        }),
        false,
      );
      expect(notModifiedRes.status).toBe(304);

      // Once mirrored to R2 / Storage, catalog rewrite returns permanent CDN URL directly
      seedAxisPosterAssetForTests({
        posterKey: "s-555-cover",
        subjectId: "555",
        detailPath: "dune-part-two",
        kind: "cover",
        mirroredUrl: "https://cdn.example.r2.dev/axis-posters/s-555-cover.jpg",
        sourceUrl: "https://cdn.yocinema.dpdns.org/m/rotating-token-xyz",
        contentType: "image/jpeg",
        updatedAtMs: Date.now(),
      });

      const directMirrored = registerAndRewriteAxisPosterUrl({
        subjectId: "555",
        detailPath: "dune-part-two",
        kind: "cover",
        rawUrl: "https://cdn.yocinema.dpdns.org/m/newer-rotating-token",
      });
      expect(directMirrored).toBe("https://cdn.example.r2.dev/axis-posters/s-555-cover.jpg");

      // And proxy endpoint redirects old bookmarks directly to the mirrored CDN URL
      const redirectRes = await handleAxisPosterRequest(
        new Request(`https://example.com${stableProxyPath}`),
        false,
      );
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get("location")).toBe(
        "https://cdn.example.r2.dev/axis-posters/s-555-cover.jpg",
      );
    } finally {
      globalThis.fetch = origFetch;
      resetAxisPosterMemoryForTests();
    }
  });

  it("caps Axis automatic MP4 startup quality at 720p while keeping 1080p manually selectable", async () => {
    const { selectAdaptiveMp4Quality } = await import("./playback-metrics");
    const qualities = [
      { resolution: 1080, url: "https://stream.yocinema.dpdns.org/m/1080" },
      { resolution: 720, url: "https://stream.yocinema.dpdns.org/m/720" },
      { resolution: 480, url: "https://stream.yocinema.dpdns.org/m/480" },
      { resolution: 360, url: "https://stream.yocinema.dpdns.org/m/360" },
    ];

    expect(
      selectAdaptiveMp4Quality(qualities, { effectiveType: "4g", downlink: 12 }, 720)?.resolution,
    ).toBe(720);
    expect(
      selectAdaptiveMp4Quality(qualities, { effectiveType: "4g", downlink: 2.2 }, 720)?.resolution,
    ).toBe(480);
    expect(
      selectAdaptiveMp4Quality(qualities, { saveData: true, effectiveType: "4g" }, 720)?.resolution,
    ).toBe(360);
    // Default cap remains 1080p for non-Axis callers
    expect(
      selectAdaptiveMp4Quality(qualities, { effectiveType: "4g", downlink: 12 })?.resolution,
    ).toBe(1080);
  });

  it("matches every integration guide cache TTL and CSP parent media domain", async () => {
    expect(AXIS_CACHE_TTLS.homeMs).toBe(5 * 60_000);
    expect(AXIS_CACHE_TTLS.browseMs).toBe(5 * 60_000);
    expect(AXIS_CACHE_TTLS.trendingMs).toBe(5 * 60_000);
    expect(AXIS_CACHE_TTLS.catalogMs).toBe(5 * 60_000);
    expect(AXIS_CACHE_TTLS.filtersMs).toBe(30 * 60_000);
    expect(AXIS_CACHE_TTLS.detailsMs).toBe(30 * 60_000);
    expect(AXIS_CACHE_TTLS.seasonsMs).toBe(60 * 60_000);
    expect(AXIS_CACHE_TTLS.captionsMs).toBe(30 * 60_000);
    expect(AXIS_CACHE_TTLS.streamMs).toBe(60_000);
    expect(AXIS_CACHE_TTLS.streamStaleMs).toBe(0);
    expect(AXIS_CACHE_TTLS.sportsLeaguesMs).toBe(60 * 60_000);
    expect(AXIS_CACHE_TTLS.sportsLiveMs).toBe(20_000);
    expect(AXIS_CACHE_TTLS.sportsScheduleMs).toBe(3 * 60_000);
    expect(AXIS_CACHE_TTLS.sportsMediaMs).toBe(10 * 60_000);
    expect(AXIS_CACHE_TTLS.sportsEventMs).toBe(45_000);
    expect(AXIS_CACHE_TTLS.sportsLiveStreamMs).toBe(30_000);

    const { AXIS_CSP_MEDIA_SOURCES } = await import("./http-security.server");
    expect(AXIS_CSP_MEDIA_SOURCES).toContain("https://*.yocinema.dpdns.org");
    expect(AXIS_CSP_MEDIA_SOURCES).toContain("https://*.jeliostarrdev.qzz.io");
  });

  it("supports /api/catalog and resolves mobile Axis streams, captions, and downloads cleanly", async () => {
    const { clearAxisCaches } = await import("./yocinema-axis.server");
    const {
      resolveAxisMobileDownload,
      resolveAxisMobileStream,
      toAxisMobileEpisodeId,
      toAxisMobileMovieSlug,
    } = await import("./mobile-axis-catalog.server");

    const origFetch = globalThis.fetch;
    const origKey = process.env["YOCINEMA_AXIS_API_KEY"];
    process.env["YOCINEMA_AXIS_API_KEY"] = "axis-test-key";

    const calledUrls: string[] = [];
    try {
      clearAxisCaches();
      globalThis.fetch = (async (url: RequestInfo | URL) => {
        const u = String(url);
        calledUrls.push(u);
        if (u.includes("/api/catalog?type=animation")) {
          return new Response(
            JSON.stringify({
              type: "animation",
              page: 1,
              count: 1,
              results: [
                {
                  title: "Spirited Away",
                  subjectId: "901",
                  subjectType: 1,
                  type: "movie",
                  detailPath: "spirited-away-jp",
                  country: "Japan",
                  hasResource: true,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("/api/tv/lucifer-abc?season=1&episode=3")) {
          return new Response(
            JSON.stringify({
              title: "Lucifer",
              detailPath: "lucifer-abc",
              season: 1,
              episode: 3,
              qualities: [
                {
                  resolution: 1080,
                  size_mb: 950,
                  duration_sec: 2700,
                  codec: "h264",
                  vipLocked: false,
                  url: "https://stream.yocinema.dpdns.org/m/lucifer-1080",
                  downloadUrl: "https://stream.yocinema.dpdns.org/m/lucifer-1080-dl",
                },
                {
                  resolution: 720,
                  size_mb: 500,
                  duration_sec: 2700,
                  codec: "h264",
                  vipLocked: false,
                  url: "https://stream.yocinema.dpdns.org/m/lucifer-720",
                  downloadUrl: "https://stream.yocinema.dpdns.org/m/lucifer-720-dl",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("/api/captions/lucifer-abc?season=1&episode=3")) {
          return new Response(
            JSON.stringify({
              detailPath: "lucifer-abc",
              captions: [
                {
                  id: "c-fr",
                  lan: "fr",
                  lanName: "French",
                  url: "https://edge.jeliostarrdev.qzz.io/m/fr.srt",
                },
                {
                  id: "c-en",
                  lan: "en",
                  lanName: "English",
                  url: "https://edge.jeliostarrdev.qzz.io/m/en.srt",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("/api/movie/oppenheimer-abc")) {
          return new Response(
            JSON.stringify({
              title: "Oppenheimer",
              detailPath: "oppenheimer-abc",
              qualities: [],
              best_free: {
                resolution: 720,
                size_mb: 1200,
                duration_sec: 10800,
                codec: "h264",
                vipLocked: false,
                url: "https://stream.yocinema.dpdns.org/m/opp-720",
                downloadUrl: "https://stream.yocinema.dpdns.org/m/opp-720-dl",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.includes("/api/captions/oppenheimer-abc")) {
          return new Response(JSON.stringify({ error: "No playable video id found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      }) as unknown as typeof fetch;

      const cat = await getAxisCatalog({ type: "animation", page: 1, limit: 20 });
      expect(cat.results.map((r) => r.detailPath)).toEqual(["spirited-away-jp"]);

      const epId = toAxisMobileEpisodeId("lucifer-abc", 1, 3);
      const tvStream = await resolveAxisMobileStream({ episodeId: epId, premium: true });
      expect(tvStream.ok).toBe(true);
      expect(tvStream.url).toBe("https://stream.yocinema.dpdns.org/m/lucifer-720");
      expect(tvStream.fallbackUrl).toBe("https://stream.yocinema.dpdns.org/m/lucifer-1080");
      expect(tvStream.qualities).toHaveLength(2);
      expect(tvStream.qualities?.map((q) => q.resolution)).toEqual([1080, 720]);
      expect(tvStream.captions).toHaveLength(2);
      expect(tvStream.subtitleUrl).toBe("https://edge.jeliostarrdev.qzz.io/m/en.srt");
      expect(tvStream.subtitleLabel).toBe("English");

      // Stream must be requested BEFORE captions per guide
      const tvStreamIdx = calledUrls.findIndex((u) => u.includes("/api/tv/lucifer-abc"));
      const tvCapsIdx = calledUrls.findIndex((u) => u.includes("/api/captions/lucifer-abc"));
      expect(tvStreamIdx).toBeGreaterThanOrEqual(0);
      expect(tvCapsIdx).toBeGreaterThan(tvStreamIdx);

      const tvDl = await resolveAxisMobileDownload({ episodeId: epId });
      expect(tvDl.ok).toBe(true);
      expect(tvDl.url).toBe("https://stream.yocinema.dpdns.org/m/lucifer-1080-dl");
      expect(tvDl.filename).toBe("Lucifer_S1E3_1080P.mp4");

      // Movie with 404 captions still plays cleanly (captions never block playback) and omits season/episode
      const movieSlug = toAxisMobileMovieSlug("oppenheimer-abc");
      const movieStream = await resolveAxisMobileStream({ movieId: movieSlug, premium: true });
      expect(movieStream.ok).toBe(true);
      expect(movieStream.url).toBe("https://stream.yocinema.dpdns.org/m/opp-720");
      expect(movieStream.captions).toEqual([]);
      const movieCapCall = calledUrls.find((u) => u.includes("/api/captions/oppenheimer-abc"));
      expect(movieCapCall).toBeTruthy();
      expect(movieCapCall).not.toContain("season=");
      expect(movieCapCall).not.toContain("episode=");
    } finally {
      globalThis.fetch = origFetch;
      if (origKey === undefined) delete process.env["YOCINEMA_AXIS_API_KEY"];
      else process.env["YOCINEMA_AXIS_API_KEY"] = origKey;
    }
  });

  it("normalizes search cache keys, deduplicates concurrent identical requests, and reports performance telemetry", async () => {
    const {
      clearAxisCaches,
      getAxisTelemetrySnapshot,
      searchAxis,
    } = await import("./yocinema-axis.server");
    const { normalizeSearchCacheKey } = await import("./axis-client-cache");

    expect(normalizeSearchCacheKey("  The   Avengers  ")).toBe("the avengers");

    const origFetch = globalThis.fetch;
    const origKey = process.env["YOCINEMA_AXIS_API_KEY"];
    process.env["YOCINEMA_AXIS_API_KEY"] = "axis-perf-key";

    let fetchCount = 0;
    let seenKeepAlive = false;
    try {
      clearAxisCaches();
      globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        fetchCount++;
        const hdrs = init?.headers as Record<string, string> | undefined;
        if (hdrs?.["Connection"]?.toLowerCase() === "keep-alive") {
          seenKeepAlive = true;
        }
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            query: "Avengers",
            total: 1,
            results: [
              {
                title: "The Avengers",
                subjectId: "av-1",
                subjectType: 1,
                type: "movie",
                detailPath: "the-avengers-1",
                countryName: "United States",
                hasResource: true,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      // Fire 3 concurrent searches with different casing/spacing -> should deduplicate into 1 upstream request
      const [r1, r2, r3] = await Promise.all([
        searchAxis({ q: "Avengers", limit: 20, feedMode: "any" }),
        searchAxis({ q: "  avengers  ", limit: 20, feedMode: "any" }),
        searchAxis({ q: "AVENGERS", limit: 20, feedMode: "any" }),
      ]);

      expect(fetchCount).toBe(1);
      expect(seenKeepAlive).toBe(true);
      expect(r1.results).toHaveLength(1);
      expect(r2.results).toHaveLength(1);
      expect(r3.results).toHaveLength(1);

      // Subsequent lookup hits L1 cache with zero extra upstream calls
      const r4 = await searchAxis({ q: "avengers", limit: 20, feedMode: "any" });
      expect(fetchCount).toBe(1);
      expect(r4.results).toHaveLength(1);

      const telemetry = getAxisTelemetrySnapshot();
      expect(telemetry.totalRequests).toBeGreaterThanOrEqual(1);
      expect(telemetry.avgLatencyMs).not.toBeNull();
      expect(telemetry.cacheHitRate).toBeGreaterThan(0);
      expect(telemetry.dedupedRequests).toBeGreaterThanOrEqual(2);
    } finally {
      globalThis.fetch = origFetch;
      if (origKey === undefined) delete process.env["YOCINEMA_AXIS_API_KEY"];
      else process.env["YOCINEMA_AXIS_API_KEY"] = origKey;
    }
  });
});
