import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachMunowatchApiKeyIfNeeded,
  boundMunowatchProxyRange,
  buildMunowatchRequestUrl,
  buildMunowatchVideoRef,
  clearMunowatchRecentErrors,
  clearMunowatchUnavailableCache,
  clearReleaseYearLookupCache,
  extractDirectMunowatchPlayUrl,
  extractMunowatchExplicitReleaseYear,
  extractMunowatchIdFromPlaceholder,
  extractReleaseYearFromPlayUrl,
  extractReleaseYearFromTitle,
  fetchMunowatchDashboard,
  fetchMunowatchDiagnostics,
  fetchMunowatchMediaSafe,
  fetchMunowatchMovie,
  fetchMunowatchSeries,
  formatMunowatchErrorMessage,
  getMunowatchRecentErrors,
  getMunowatchTicketSecretStatus,
  isMunowatchApiKeyConfigured,
  isMunowatchApiOriginUrl,
  isMunowatchDeadItemResponse,
  isMunowatchMovieUnavailable,
  isMunowatchPlaceholderDescription,
  isMunowatchPlaceholderTitle,
  isMunowatchPlaceholderVj,
  isSafeMunowatchMediaUrl,
  lookupReleaseYearByTitle,
  munowatchApiKey,
  munowatchBaseUrl,
  normalizeMunowatchApiKey,
  normalizeMunowatchBaseUrl,
  normalizeTitleForYearMatch,
  normalizeVjName,
  parseMunowatchDurationMinutes,
  parseMunowatchQualities,
  parseMunowatchRefFromVideoUrl,
  parseMunowatchSizeBytes,
  parseMunowatchYearValue,
  resolveMunowatchPlayRecord,
  resolveMunowatchPlayUrl,
  resolveMunowatchReleaseYear,
  resolveMunowatchSeriesPlayUrl,
  scrubMunowatchSecrets,
  sealMunowatchUpstreamUrl,
  searchMunowatch,
  setMunowatchBaseUrlOverride,
  setSoftwatchBackupEnabledForTests,
  signMunowatchTicket,
  unsealMunowatchUpstreamUrl,
  verifyMunowatchTicket,
  verifyMunowatchTicketDetailed,
} from "./munowatch.server";
import {
  fetchLiveMunowatchSeriesBySlugOrId,
  loadLiveMunowatchCatalog,
  searchLiveMunowatch,
} from "./munowatch-live.server";
import { catalogCache } from "./cache.server";
import { resetStreamLinkCacheForTests } from "./stream-link-cache.server";
import { resetSoftwatchBackupForTests } from "./softwatch-backup.server";

describe("munowatch parsers & validators", () => {
  afterEach(() => {
    setMunowatchBaseUrlOverride(null);
    setSoftwatchBackupEnabledForTests(null);
    resetSoftwatchBackupForTests();
    clearMunowatchUnavailableCache();
    clearMunowatchRecentErrors();
    clearReleaseYearLookupCache();
    vi.restoreAllMocks();
  });

  it("normalizes VJ names without double 'VJ' prefixes", () => {
    expect(normalizeVjName("vj junior")).toBe("Junior");
    expect(normalizeVjName("VJ Ice P")).toBe("Ice P");
    expect(normalizeVjName("V.J. hd")).toBe("HD");
    expect(normalizeVjName("VJ Little T")).toBe("Little T");
    expect(normalizeVjName("  emmy  ")).toBe("Emmy");
    expect(normalizeVjName("")).toBe("");
    expect(normalizeVjName(null)).toBe("");
  });

  it("parses both episode-style (47h 10m -> 47m) and movie-style (01h 24m -> 84m) durations", () => {
    expect(parseMunowatchDurationMinutes("47h 10m")).toBe(47);
    expect(parseMunowatchDurationMinutes("53h 40m")).toBe(54);
    expect(parseMunowatchDurationMinutes("01h 24m")).toBe(84);
    expect(parseMunowatchDurationMinutes("02h 05m")).toBe(125);
    expect(parseMunowatchDurationMinutes("95m")).toBe(95);
    expect(parseMunowatchDurationMinutes("42:15")).toBe(42);
    expect(parseMunowatchDurationMinutes(5400)).toBe(90);
    expect(parseMunowatchDurationMinutes("")).toBe(0);
  });

  it("parses file size strings and quality tiers", () => {
    expect(parseMunowatchSizeBytes("742.5 MB")).toBe(Math.round(742.5 * 1024 * 1024));
    expect(parseMunowatchSizeBytes("1.5 GB")).toBe(Math.round(1.5 * 1024 * 1024 * 1024));
    expect(parseMunowatchSizeBytes("")).toBeNull();

    expect(parseMunowatchQualities("4K UHD")).toEqual(["720p", "1080p", "4K"]);
    expect(parseMunowatchQualities("1080p FHD")).toEqual(["720p", "1080p"]);
    expect(parseMunowatchQualities("480p SD")).toEqual(["480p", "720p"]);
  });

  it("round-trips munowatch:// media references", () => {
    const movieRef = buildMunowatchVideoRef({ kind: "movie", id: "69022" });
    expect(movieRef).toBe("munowatch://movie/69022");
    expect(parseMunowatchRefFromVideoUrl(movieRef)).toEqual({ kind: "movie", id: "69022" });

    const seriesRef = buildMunowatchVideoRef({ kind: "series", code: "silo" });
    expect(seriesRef).toBe("munowatch://series/silo");
    expect(parseMunowatchRefFromVideoUrl(seriesRef)).toEqual({ kind: "series", code: "silo" });

    expect(parseMunowatchRefFromVideoUrl("https://cdn.example.com/file.mp4")).toBeNull();
  });

  it("blocks insecure, local, private, and credentialed URLs against SSRF", () => {
    expect(isSafeMunowatchMediaUrl("https://munotek-vault.b-cdn.net/video.mp4")).toBe(true);
    expect(isSafeMunowatchMediaUrl("http://munotek-vault.b-cdn.net/video.mp4")).toBe(false);
    expect(isSafeMunowatchMediaUrl("https://localhost/video.mp4")).toBe(false);
    expect(isSafeMunowatchMediaUrl("https://127.0.0.1/video.mp4")).toBe(false);
    expect(isSafeMunowatchMediaUrl("https://192.168.1.10/video.mp4")).toBe(false);
    expect(isSafeMunowatchMediaUrl("https://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isSafeMunowatchMediaUrl("https://10.0.0.1/internal.mp4")).toBe(false);
    expect(isSafeMunowatchMediaUrl("https://user:pass@cdn.example.com/video.mp4")).toBe(false);
  });

  it("bounds open-ended and oversized proxy Range headers to 64 KB initial probe, 4 MB startup, and 10 MB progressive/EOF chunks", () => {
    expect(boundMunowatchProxyRange(null)).toBe(`bytes=0-${64 * 1024 - 1}`);
    expect(boundMunowatchProxyRange("bytes=0-")).toBe(`bytes=0-${64 * 1024 - 1}`);
    expect(boundMunowatchProxyRange("bytes=1048576-")).toBe(
      `bytes=1048576-${1048576 + 4 * 1024 * 1024 - 1}`,
    );
    expect(boundMunowatchProxyRange("bytes=0-65535")).toBe("bytes=0-65535");
    expect(boundMunowatchProxyRange("bytes=0-50000000")).toBe(`bytes=0-${10 * 1024 * 1024 - 1}`);
    expect(boundMunowatchProxyRange("bytes=-65536")).toBe("bytes=-65536");
  });

  it("signs, verifies, seals upstream URLs with AES-256-GCM, and rejects tampered or expired playback tickets", () => {
    const now = Math.floor(Date.now() / 1000);
    const cdnUrl = "https://munotech2.b-cdn.net/sample/movie.mp4";
    const sealed = sealMunowatchUpstreamUrl(cdnUrl);
    expect(sealed).toBeTruthy();
    expect(sealed).not.toContain("b-cdn.net");
    expect(unsealMunowatchUpstreamUrl(sealed)).toBe(cdnUrl);
    expect(unsealMunowatchUpstreamUrl(`${sealed}tampered`)).toBeNull();
    expect(sealMunowatchUpstreamUrl("http://127.0.0.1/private.mp4")).toBeUndefined();

    const valid = signMunowatchTicket({
      kind: "movie",
      munowatchId: "69022",
      userId: "user-123",
      isFreePreview: false,
      sealedUrl: sealed,
      exp: now + 300,
    });
    const verified = verifyMunowatchTicket(valid);
    expect(verified).not.toBeNull();
    expect(verified?.munowatchId).toBe("69022");
    expect(verified?.userId).toBe("user-123");
    expect(unsealMunowatchUpstreamUrl(verified?.sealedUrl)).toBe(cdnUrl);

    const [payloadB64, sigB64] = valid.split(".");
    expect(verifyMunowatchTicket(`${payloadB64}.tampered_${sigB64}`)).toBeNull();

    const expired = signMunowatchTicket({
      kind: "channel",
      munowatchId: "1",
      userId: "user-123",
      isFreePreview: true,
      exp: now - 10,
    });
    expect(verifyMunowatchTicket(expired)).toBeNull();
  });

  it("detects dashboard placeholder titles, descriptions, VJs, IDs, and verified playable URLs", () => {
    expect(isMunowatchPlaceholderTitle("Media #1990")).toBe(true);
    expect(isMunowatchPlaceholderTitle("media #67581")).toBe(true);
    expect(isMunowatchPlaceholderTitle("Untitled")).toBe(true);
    expect(isMunowatchPlaceholderTitle("")).toBe(true);
    expect(isMunowatchPlaceholderTitle("Pele Birth of a Legend")).toBe(false);

    expect(
      isMunowatchPlaceholderDescription(
        "Available for instant high-speed streaming via MunoWatch proxy.",
      ),
    ).toBe(true);
    expect(isMunowatchPlaceholderDescription("")).toBe(true);
    expect(
      isMunowatchPlaceholderDescription(
        "Peles meteoric rise from the slums of Sao Paulo to leading Brazil.",
      ),
    ).toBe(false);

    expect(isMunowatchPlaceholderVj("VJ Luganda")).toBe(true);
    expect(isMunowatchPlaceholderVj("Luganda")).toBe(true);
    expect(isMunowatchPlaceholderVj("")).toBe(true);
    expect(isMunowatchPlaceholderVj("Vj Junior")).toBe(false);

    expect(
      extractMunowatchIdFromPlaceholder({
        munowatch_id: null,
        title: "Media #1990",
        slug: "media-1990-mw-1990",
      }),
    ).toBe("1990");
    expect(
      extractMunowatchIdFromPlaceholder({
        munowatch_id: "67581",
        title: "Nocturne",
        slug: "nocturne-mw-67581",
      }),
    ).toBe("67581");

    expect(
      extractDirectMunowatchPlayUrl({
        playingurl: "https://munotech3.b-cdn.net/6ac6e/e2a/06a3b~1.mp4",
        streamurl: "/stream/1990",
      }),
    ).toBe("https://munotech3.b-cdn.net/6ac6e/e2a/06a3b~1.mp4");
    expect(
      extractDirectMunowatchPlayUrl({
        playingurl: "",
        streamurl: "/stream/1990",
      }),
    ).toBeNull();
    expect(
      extractDirectMunowatchPlayUrl({
        playingurl: "https://munotek-vault.b-cdn.net/......",
        streamurl: "/stream/67906?api_key=......",
      }),
    ).toBeNull();
  });

  it("detects dead upstream HTTP 500 items, negative-caches them without retries, and avoids recentErrors spam", async () => {
    expect(isMunowatchDeadItemResponse(500, '{"error":"download failed: 500"}')).toBe(true);
    expect(isMunowatchDeadItemResponse(404, "not found")).toBe(true);
    expect(isMunowatchDeadItemResponse(500, "internal gateway error")).toBe(false);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "download failed: 500" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );

    // First call hits upstream once (no retry loop on dead item) and caches 4760 as unavailable
    await expect(fetchMunowatchMovie("4760")).rejects.toThrow(/500/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isMunowatchMovieUnavailable("4760")).toBe(true);
    expect(getMunowatchRecentErrors()).toHaveLength(0);

    // Second call short-circuits immediately via negative cache with zero upstream calls
    await expect(fetchMunowatchMovie("4760")).rejects.toThrow(/unavailable/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // resolveMunowatchPlayUrl also short-circuits cleanly for cached dead IDs
    const playUrl = await resolveMunowatchPlayUrl("4760");
    expect(playUrl).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("short-circuits resolveMunowatchPlayUrl when /movie/:id/play returns dead-item 500 without falling back to /movie/:id", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "download failed: 500" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );

    const playUrl = await resolveMunowatchPlayUrl("4604");
    expect(playUrl).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isMunowatchMovieUnavailable("4604")).toBe(true);
    expect(getMunowatchRecentErrors()).toHaveLength(0);
  });

  it("parses explicit release years from numbers and dates while ignoring upstream response timestamps", () => {
    expect(parseMunowatchYearValue(2022, 2027)).toBe(2022);
    expect(parseMunowatchYearValue("2019", 2027)).toBe(2019);
    expect(parseMunowatchYearValue("2016-08-12", 2027)).toBe(2016);
    expect(parseMunowatchYearValue("Aug 12, 2004", 2027)).toBe(2004);
    expect(parseMunowatchYearValue(1080, 2027)).toBeNull();
    expect(parseMunowatchYearValue(0, 2027)).toBeNull();
    expect(parseMunowatchYearValue("2099", 2027)).toBeNull();

    // Never uses `timestamp` (current server clock)
    expect(
      extractMunowatchExplicitReleaseYear({
        release_year: null,
        year: null,
        release_date: null,
      }),
    ).toBeNull();
    expect(
      extractMunowatchExplicitReleaseYear(
        { release_year: null },
        { release_date: "2023-09-29" },
      ),
    ).toBe(2023);
  });

  it("extracts bracketed release years from titles without misreading numeric titles", () => {
    expect(extractReleaseYearFromTitle("Boonie Bears: Back to Earth (2022)", 2027)).toBe(2022);
    expect(extractReleaseYearFromTitle("Avatar [2009]", 2027)).toBe(2009);
    expect(extractReleaseYearFromTitle("2012", 2027)).toBeNull();
    expect(extractReleaseYearFromTitle("1917", 2027)).toBeNull();
    expect(extractReleaseYearFromTitle("Blade Runner 2049", 2027)).toBeNull();
  });

  it("extracts release years from Munowatch playingurl filenames while ignoring folders, resolutions, and hashes", () => {
    expect(
      extractReleaseYearFromPlayUrl(
        "https://munotek-vault.b-cdn.net/2026/movies/Avatar.The.Way.of.Water.2022.Part%20-1%201080p.WEBRip.x264-RARBG.mp4",
        2027,
      ),
    ).toBe(2022);
    expect(
      extractReleaseYearFromPlayUrl(
        "https://cdn.example.com/uploads/Boonie%20Bears%20Back%20To%20Earth%20(2022)%20Kevo.mp4",
        2027,
      ),
    ).toBe(2022);
    expect(
      extractReleaseYearFromPlayUrl(
        "https://cdn.example.com/2026/6ac6e/e2a/movie_2160p_1080p_x264.mp4",
        2027,
      ),
    ).toBeNull();
  });

  it("resolves authoritative release years via lookup without sequel confusion", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("the%20platform%202")) {
        return new Response(
          JSON.stringify({
            d: [
              { id: "tt8228288", l: "The Platform", qid: "movie", y: 2019 },
              { id: "tt27729779", l: "The Platform 2", qid: "movie", y: 2024 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("wicker%20parker")) {
        return new Response(
          JSON.stringify({
            d: [{ id: "tt0324554", l: "Wicker Park", qid: "movie", y: 2004 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("timecop")) {
        return new Response(
          JSON.stringify({
            d: [{ id: "tt0111438", l: "Timecop", qid: "movie", y: 1994 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ d: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    expect(await lookupReleaseYearByTitle("The Platform 2", "movie", { maxYear: 2027 })).toBe(2024);
    expect(await lookupReleaseYearByTitle("Wicker Parker", "movie", { maxYear: 2027 })).toBe(2004);
    expect(
      await lookupReleaseYearByTitle("Timecop", "movie", { hintedYear: 2026, maxYear: 2027 }),
    ).toBe(1994);
    expect(
      await lookupReleaseYearByTitle("Just Say It Merry Hearts Tumbeetu", "movie", {
        maxYear: 2027,
      }),
    ).toBeNull();
    expect(fetchMock).toHaveBeenCalled();
  });

  it("follows the release-year resolution priority order cleanly", async () => {
    const knownCatalogYearByTitle = new Map<string, number>([
      [normalizeTitleForYearMatch("The Creator"), 2023],
    ]);

    // 1. Explicit upstream API year wins over everything else
    expect(
      await resolveMunowatchReleaseYear({
        title: "The Creator (2020)",
        kind: "movie",
        explicitSources: [{ release_year: 2023 }],
        existingReleaseYear: 2019,
        knownCatalogYearByTitle,
        currentYear: 2026,
      }),
    ).toBe(2023);

    // 2. Preserves an existing curated non-default DB year (< currentYear)
    expect(
      await resolveMunowatchReleaseYear({
        title: "The Creator",
        kind: "movie",
        existingReleaseYear: 2021,
        knownCatalogYearByTitle,
        currentYear: 2026,
      }),
    ).toBe(2021);

    // 3. Uses already-imported catalog year when existing DB year is defaulted (2026)
    expect(
      await resolveMunowatchReleaseYear({
        title: "The Creator",
        kind: "movie",
        existingReleaseYear: 2026,
        knownCatalogYearByTitle,
        currentYear: 2026,
      }),
    ).toBe(2023);

    // 4. Uses bracketed year in title when not in catalog map
    expect(
      await resolveMunowatchReleaseYear({
        title: "Boonie Bears: Back to Earth (2022)",
        kind: "movie",
        existingReleaseYear: 2026,
        currentYear: 2026,
      }),
    ).toBe(2022);

    // 5. Authoritative lookup beats VJ upload year in filename (e.g. Timecop 2026 filename -> 1994)
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          d: [{ id: "tt0111438", l: "Timecop", qid: "movie", y: 1994 }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    expect(
      await resolveMunowatchReleaseYear({
        title: "Timecop",
        kind: "movie",
        playingUrl: "https://cdn.example.com/Time.Cop.2026.VJ.Emmy.1080p.mp4",
        existingReleaseYear: 2026,
        allowExternalLookup: true,
        currentYear: 2026,
      }),
    ).toBe(1994);

    // 6. Falls back to video filename year when lookup is unavailable/empty
    expect(
      await resolveMunowatchReleaseYear({
        title: "Avatar The Way of Water",
        kind: "movie",
        playingUrl:
          "https://cdn.example.com/Avatar.The.Way.of.Water.2022.1080p.WEBRip.x264.mp4",
        allowExternalLookup: false,
        currentYear: 2026,
      }),
    ).toBe(2022);

    // 7. Falls back to currentYear when nothing matches
    expect(
      await resolveMunowatchReleaseYear({
        title: "Unknown Local Ugandan Comedy Special",
        kind: "movie",
        allowExternalLookup: false,
        currentYear: 2026,
      }),
    ).toBe(2026);
  });

  it("validates and normalizes Munowatch base URLs while preserving path prefixes and blocking SSRF targets", () => {
    expect(normalizeMunowatchBaseUrl("https://proxy.example.com/")).toBe(
      "https://proxy.example.com",
    );
    expect(normalizeMunowatchBaseUrl("https://proxy.example.com/munowatch/v1/")).toBe(
      "https://proxy.example.com/munowatch/v1",
    );
    expect(normalizeMunowatchBaseUrl("http://proxy.example.com")).toBeNull();
    expect(normalizeMunowatchBaseUrl("https://localhost/api")).toBeNull();
    expect(normalizeMunowatchBaseUrl("https://127.0.0.1/api")).toBeNull();
    expect(normalizeMunowatchBaseUrl("https://169.254.169.254/latest")).toBeNull();
    expect(normalizeMunowatchBaseUrl("https://user:pass@proxy.example.com")).toBeNull();

    expect(setMunowatchBaseUrlOverride("https://mirror.example.com/muno/")).toBe(
      "https://mirror.example.com/muno",
    );
    expect(munowatchBaseUrl()).toBe("https://mirror.example.com/muno");
    expect(() => setMunowatchBaseUrlOverride("http://10.0.0.1")).toThrow(/HTTPS/i);
    expect(setMunowatchBaseUrlOverride(null)).toBeNull();
  });

  it("formats HTML 404 and 200 HTML responses cleanly without leaking raw HTML tags and records /dashboard errors", async () => {
    const google404Html = `<html><head>
<meta http-equiv="content-type" content="text/html;charset=utf-8">
<title>404 Page not found</title>
</head><body><h1>Error: Page not found</h1></body></html>`;

    const formatted = formatMunowatchErrorMessage(
      404,
      "/dashboard",
      google404Html,
      "text/html; charset=utf-8",
      "https://mumowatch.ai.studio",
    );
    expect(formatted).toContain("HTTP 404");
    expect(formatted).toContain("404 Page not found");
    expect(formatted).not.toMatch(/<html|<head|<body|<title/i);

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(google404Html, {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );

    let thrownMessage = "";
    try {
      await fetchMunowatchDashboard();
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }
    expect(thrownMessage).toContain("HTTP 404");
    expect(thrownMessage).toContain("/dashboard");
    expect(thrownMessage).not.toMatch(/<html|<head/i);
    // Attempts /dashboard, then falls back to /api/dashboard once
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getMunowatchRecentErrors()).toHaveLength(1);
    expect(getMunowatchRecentErrors()[0]?.endpoint).toBe("/dashboard");

    // 200 OK HTML page should also fail with a clean error rather than SyntaxError: Unexpected token '<'
    fetchMock.mockResolvedValueOnce(
      new Response("<!DOCTYPE html><html><head><title>Login</title></head><body>Hi</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    );
    await expect(fetchMunowatchDashboard()).rejects.toThrow(/returned HTML \(Login\) instead of JSON/i);
  });

  it("falls back from /dashboard 404 to /api/dashboard when the proxy mounts dashboard under /api", async () => {
    setMunowatchBaseUrlOverride("https://proxy.example.com/v2");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://proxy.example.com/v2/dashboard") {
        return new Response("<html><title>404 Page not found</title></html>", {
          status: 404,
          headers: { "content-type": "text/html" },
        });
      }
      if (url === "https://proxy.example.com/v2/api/dashboard") {
        return new Response(
          JSON.stringify({
            sections: [{ name: "Trending", items: [{ id: "101", title: "Test Movie" }] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const dash = await fetchMunowatchDashboard();
    expect(dash.sections).toHaveLength(1);
    expect(dash.sections?.[0]?.items?.[0]?.title).toBe("Test Movie");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const diag = await fetchMunowatchDiagnostics();
    expect(diag.reachable).toBe(true);
    expect(diag.dashboardReachable).toBe(true);
    expect(diag.offlineReason).toBeNull();
  });

  it("attaches MUNOWATCH_API_KEY via path prefix server-side, preserves query params, and redacts secrets in errors and redirects", async () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    try {
      delete process.env["MUNOWATCH_API_KEY"];
      expect(isMunowatchApiKeyConfigured()).toBe(false);
      expect(buildMunowatchRequestUrl("/dashboard", "https://mumowatch.ai.studio")).toBe(
        "https://mumowatch.ai.studio/dashboard",
      );

      // Missing key returns clear HTTP 401 diagnostics
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(
          JSON.stringify({
            error: "Access denied",
            status: 401,
            message: "Missing or invalid API key in URL.",
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      );
      const missingDiag = await fetchMunowatchDiagnostics();
      expect(missingDiag.reachable).toBe(false);
      expect(missingDiag.apiKeyConfigured).toBe(false);
      expect(missingDiag.authError).toBe(true);
      expect(missingDiag.offlineReason).toContain("MUNOWATCH_API_KEY");

      // Configured key is placed in the path prefix for endpoints, search queries, and play redirects
      process.env["MUNOWATCH_API_KEY"] = "secret-muno-key-999";
      expect(isMunowatchApiKeyConfigured()).toBe(true);
      expect(buildMunowatchRequestUrl("/dashboard", "https://mumowatch.ai.studio")).toBe(
        "https://mumowatch.ai.studio/secret-muno-key-999/dashboard",
      );
      expect(buildMunowatchRequestUrl("/search?q=action&type=movie", "https://mumowatch.ai.studio")).toBe(
        "https://mumowatch.ai.studio/secret-muno-key-999/search?q=action&type=movie",
      );

      // Secret scrubbing redacts both query param values and raw key occurrences
      const scrubbed = scrubMunowatchSecrets(
        "Failed GET https://mumowatch.ai.studio/secret-muno-key-999/dashboard?api_key=secret-muno-key-999",
      );
      expect(scrubbed).not.toContain("secret-muno-key-999");
      expect(scrubbed).toContain("api_key=[REDACTED]");

      // Search sends path-prefixed key and resolves JSON
      vi.restoreAllMocks();
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ query: "action", total: 1, movies: [{ id: "42", title: "Hitman" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const searchRes = await searchMunowatch("action", "movie");
      expect(searchRes.movies?.[0]?.title).toBe("Hitman");
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        "https://mumowatch.ai.studio/secret-muno-key-999/search?q=action&type=movie",
      );

      // Play URL resolution sends path-prefixed key and never leaks api_key in redirect target
      fetchMock.mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://munotek-vault.b-cdn.net/videos/hitman.mp4" },
        }),
      );
      const playUrl = await resolveMunowatchPlayUrl("42", { forceRefresh: true });
      expect(playUrl).toBe("https://munotek-vault.b-cdn.net/videos/hitman.mp4");
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
        "https://mumowatch.ai.studio/secret-muno-key-999/movie/42/play",
      );

      // Normalization extracts clean keys from commonly pasted formats
      expect(normalizeMunowatchApiKey("plain_key_123")).toBe("plain_key_123");
      expect(normalizeMunowatchApiKey("?api_key=plain_key_123")).toBe("plain_key_123");
      expect(normalizeMunowatchApiKey("api_key=plain_key_123")).toBe("plain_key_123");
      expect(normalizeMunowatchApiKey("MUNOWATCH_API_KEY=plain_key_123")).toBe("plain_key_123");
      expect(normalizeMunowatchApiKey("Bearer plain_key_123")).toBe("plain_key_123");
      expect(normalizeMunowatchApiKey("X-Api-Key: jn_dev_abc123")).toBe("jn_dev_abc123");
      expect(normalizeMunowatchApiKey("/jn_dev_abc123/dashboard")).toBe("jn_dev_abc123");
      expect(
        normalizeMunowatchApiKey("https://mumowatch.ai.studio/jn_dev_abc123/dashboard"),
      ).toBe("jn_dev_abc123");
      expect(
        normalizeMunowatchApiKey("https://mumowatch.ai.studio/dashboard?api_key=plain_key_123"),
      ).toBe("plain_key_123");
      expect(normalizeMunowatchApiKey("   ")).toBeNull();
    } finally {
      if (prevKey === undefined) {
        delete process.env["MUNOWATCH_API_KEY"];
      } else {
        process.env["MUNOWATCH_API_KEY"] = prevKey;
      }
    }
  });

  it("extracts embedded ?api_key from MUNOWATCH_API_BASE_URL fallback and keeps api_key strictly on Munowatch API-origin media hops", async () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    const prevBase = process.env["MUNOWATCH_API_BASE_URL"];
    try {
      delete process.env["MUNOWATCH_API_KEY"];
      process.env["MUNOWATCH_API_BASE_URL"] = "https://mumowatch.ai.studio?api_key=embedded_key_777";
      setMunowatchBaseUrlOverride(null);

      // Base URL stays clean (no leaked secret) while munowatchApiKey extracts the fallback key
      expect(munowatchBaseUrl()).toBe("https://mumowatch.ai.studio");
      expect(munowatchApiKey()).toBe("embedded_key_777");

      // API-origin URLs receive path-prefixed key, third-party CDNs never do
      expect(isMunowatchApiOriginUrl("https://mumowatch.ai.studio/movie/99/play")).toBe(true);
      expect(isMunowatchApiOriginUrl("https://munotek-vault.b-cdn.net/videos/99.mp4")).toBe(false);
      expect(attachMunowatchApiKeyIfNeeded("https://mumowatch.ai.studio/movie/99/play")).toBe(
        "https://mumowatch.ai.studio/embedded_key_777/movie/99/play",
      );
      expect(attachMunowatchApiKeyIfNeeded("https://munotek-vault.b-cdn.net/videos/99.mp4")).toBe(
        "https://munotek-vault.b-cdn.net/videos/99.mp4",
      );

      // fetchMunowatchMediaSafe attaches path-prefixed key on Hop 1 and strips it when following 302 to Bunny CDN
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: "https://munotek-vault.b-cdn.net/videos/99.mp4" },
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2, 3]), {
            status: 206,
            headers: { "content-type": "video/mp4" },
          }),
        );

      const res = await fetchMunowatchMediaSafe(
        "https://mumowatch.ai.studio/movie/99/play",
        { Range: "bytes=0-2" },
        new AbortController().signal,
        "GET",
      );
      expect(res.status).toBe(206);
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        "https://mumowatch.ai.studio/embedded_key_777/movie/99/play",
      );
      expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
        "https://munotek-vault.b-cdn.net/videos/99.mp4",
      );
    } finally {
      if (prevKey === undefined) delete process.env["MUNOWATCH_API_KEY"];
      else process.env["MUNOWATCH_API_KEY"] = prevKey;
      if (prevBase === undefined) delete process.env["MUNOWATCH_API_BASE_URL"];
      else process.env["MUNOWATCH_API_BASE_URL"] = prevBase;
      setMunowatchBaseUrlOverride(null);
    }
  });

  it("queries /serie/{id} first for series details and falls back to /series/{id} only on 404", async () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    try {
      process.env["MUNOWATCH_API_KEY"] = "serie-test-key";
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            title: "Money Heist",
            series_code: "68025",
            vj: "VJ Junior",
            episodes: [{ id: "70001", title: "Episode 1", season: 1, episode: 1 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const series = await fetchMunowatchSeries("68025");
      expect(series.title).toBe("Money Heist");
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        "https://mumowatch.ai.studio/serie-test-key/serie/68025",
      );

      // On 404 from /serie/{id}, falls back to /series/{id}
      fetchMock
        .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ title: "Fallback Show", series_code: "68026", episodes: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      const fallback = await fetchMunowatchSeries("68026");
      expect(fallback.title).toBe("Fallback Show");
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
        "https://mumowatch.ai.studio/serie-test-key/serie/68026",
      );
      expect(String(fetchMock.mock.calls[2]?.[0])).toBe(
        "https://mumowatch.ai.studio/serie-test-key/series/68026",
      );
    } finally {
      if (prevKey === undefined) delete process.env["MUNOWATCH_API_KEY"];
      else process.env["MUNOWATCH_API_KEY"] = prevKey;
    }
  });

  it("does not blacklist movies when upstream returns transient HTTP 503", async () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    try {
      process.env["MUNOWATCH_API_KEY"] = "transient-503-key";
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("<html><title>503 Server Error</title></html>", {
          status: 503,
          headers: { "content-type": "text/html" },
        }),
      );

      await expect(fetchMunowatchMovie("67906")).rejects.toThrow(/503/);
      expect(isMunowatchMovieUnavailable("67906")).toBe(false);
    } finally {
      if (prevKey === undefined) delete process.env["MUNOWATCH_API_KEY"];
      else process.env["MUNOWATCH_API_KEY"] = prevKey;
    }
  });

  it("extracts series from dashboard sections and does not poison live catalog cache on HTTP 503", async () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    try {
      process.env["MUNOWATCH_API_KEY"] = "live-catalog-key";
      catalogCache.invalidate("munowatch:live:dashboard:v2");

      // First call fails with 503 — must NOT poison the cache for subsequent calls
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("503", { status: 503 }))
        .mockResolvedValueOnce(new Response("503", { status: 503 }))
        .mockResolvedValueOnce(new Response("503", { status: 503 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              sections: [
                {
                  title: "Trending Movies",
                  items: [{ id: "101", title: "Extraction (2023)", vj: "VJ Junior" }],
                },
                {
                  title: "TV Series",
                  items: [{ id: "202", title: "Squid Game", vj: "VJ Jingo" }],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );

      const first = await loadLiveMunowatchCatalog();
      expect(first.movies).toHaveLength(0);
      expect(first.series).toHaveLength(0);

      // Second call immediately retries upstream because 503 was not cached
      const recovered = await loadLiveMunowatchCatalog();
      expect(recovered.movies).toHaveLength(1);
      expect(recovered.movies[0]?.title).toBe("Extraction (2023)");
      expect(recovered.series).toHaveLength(1);
      expect(recovered.series[0]?.title).toBe("Squid Game");
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      catalogCache.invalidate("munowatch:live:dashboard:v2");
      if (prevKey === undefined) delete process.env["MUNOWATCH_API_KEY"];
      else process.env["MUNOWATCH_API_KEY"] = prevKey;
    }
  });

  it("handles 200 JSON play responses, 200 direct media streams, 503->/movie/{id} fallback, and series episode play resolution", async () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    try {
      process.env["MUNOWATCH_API_KEY"] = "play-pipeline-key";
      resetStreamLinkCacheForTests();

      // 1. 200 OK JSON nested data.play_url
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { play_url: "https://munotek-vault.b-cdn.net/videos/movie_501_1080p.mp4", quality: "1080p" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      const r1 = await resolveMunowatchPlayRecord("501", { forceRefresh: true });
      expect(r1.entry?.resolvedUrl).toBe("https://munotek-vault.b-cdn.net/videos/movie_501_1080p.mp4");
      expect(r1.entry?.format).toBe("mp4");
      expect(r1.entry?.quality).toBe("1080p");

      // 2. 200 OK direct video/mp4 stream returned directly by /movie/{id}/play (no redirect)
      fetchMock.mockResolvedValueOnce(
        new Response(new Uint8Array([0, 0, 0, 24]), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        }),
      );
      const r2 = await resolveMunowatchPlayRecord("502", { forceRefresh: true });
      expect(r2.entry?.resolvedUrl).toBe("https://mumowatch.ai.studio/movie/502/play");
      expect(r2.entry?.format).toBe("mp4");

      // 3. /movie/{id}/play returns 503, rescued by /movie/{id} fallback returning valid playingurl
      fetchMock
        .mockResolvedValueOnce(new Response("<html><title>503</title></html>", { status: 503, headers: { "content-type": "text/html" } }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              id: "503",
              title: "Fallback Rescue",
              playingurl: "https://munotek-vault.b-cdn.net/videos/rescue_503.m3u8",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      const r3 = await resolveMunowatchPlayRecord("503", { forceRefresh: true });
      expect(r3.entry?.resolvedUrl).toBe("https://munotek-vault.b-cdn.net/videos/rescue_503.m3u8");
      expect(r3.entry?.format).toBe("hls");

      // 4. Series episode play resolution routes through /serie/{code} -> expiration-aware play cache
      fetchMock
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              title: "Prison Break",
              series_code: "9100",
              seasons: [
                {
                  season: 1,
                  episodes: [{ id: "9102", title: "Episode 2", season: 1, episode: 2 }],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: "https://munotek-vault.b-cdn.net/series/pb_s1e2.mp4" },
          }),
        );
      const epPlay = await resolveMunowatchSeriesPlayUrl("9100", 1, 2, { forceRefresh: true });
      expect(epPlay?.episodeId).toBe("9102");
      expect(epPlay?.cdnUrl).toBe("https://munotek-vault.b-cdn.net/series/pb_s1e2.mp4");
    } finally {
      resetStreamLinkCacheForTests();
      if (prevKey === undefined) delete process.env["MUNOWATCH_API_KEY"];
      else process.env["MUNOWATCH_API_KEY"] = prevKey;
    }
  });

  it("enforces deterministic MUNOWATCH_TICKET_SECRET validation, detailed ticket reasons, and never treats MUNOWATCH_TICKET_SECRET as an outbound API key", () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    const prevTicketSecret = process.env["MUNOWATCH_TICKET_SECRET"];
    try {
      delete process.env["MUNOWATCH_API_KEY"];
      process.env["MUNOWATCH_TICKET_SECRET"] = "super-strong-vercel-ticket-secret-2026";

      // MUNOWATCH_TICKET_SECRET must NEVER be picked up as an outbound MunoWatch API key
      expect(munowatchApiKey()).toBeNull();

      const status = getMunowatchTicketSecretStatus();
      expect(status.configuredExplicitly).toBe(true);
      expect(status.source).toBe("MUNOWATCH_TICKET_SECRET");
      expect(status.deterministic).toBe(true);

      const ticket = signMunowatchTicket({
        kind: "movie",
        munowatchId: "67906",
        userId: "user-vercel-1",
        isFreePreview: false,
        sealedUrl: sealMunowatchUpstreamUrl("https://munotek-vault.b-cdn.net/movies/67906.mp4"),
        sealedUrlExpMs: Date.now() + 300_000,
        exp: Math.floor(Date.now() / 1000) + 600,
      });

      const validRes = verifyMunowatchTicketDetailed(ticket);
      expect(validRes.ok).toBe(true);
      if (validRes.ok) {
        expect(validRes.payload.munowatchId).toBe("67906");
        expect(unsealMunowatchUpstreamUrl(validRes.payload.sealedUrl)).toBe(
          "https://munotek-vault.b-cdn.net/movies/67906.mp4",
        );
      }

      // Changing secret simulates mismatched serverless containers -> explicit invalid_signature
      process.env["MUNOWATCH_TICKET_SECRET"] = "different-secret-on-other-container";
      expect(verifyMunowatchTicketDetailed(ticket)).toEqual({
        ok: false,
        reason: "invalid_signature",
      });

      // Expired ticket returns explicit expired reason
      const expiredTicket = signMunowatchTicket({
        kind: "episode",
        munowatchId: "9102",
        userId: "user-vercel-1",
        isFreePreview: true,
        exp: Math.floor(Date.now() / 1000) - 30,
      });
      expect(verifyMunowatchTicketDetailed(expiredTicket)).toEqual({
        ok: false,
        reason: "expired",
      });
      expect(verifyMunowatchTicketDetailed("")).toEqual({ ok: false, reason: "missing" });
      expect(verifyMunowatchTicketDetailed("not-a-valid-ticket")).toEqual({
        ok: false,
        reason: "malformed",
      });
    } finally {
      if (prevKey === undefined) delete process.env["MUNOWATCH_API_KEY"];
      else process.env["MUNOWATCH_API_KEY"] = prevKey;
      if (prevTicketSecret === undefined) delete process.env["MUNOWATCH_TICKET_SECRET"];
      else process.env["MUNOWATCH_TICKET_SECRET"] = prevTicketSecret;
    }
  });

  it("automatically fails over to SoftWatch live backup and local snapshot when primary MunoWatch returns HTTP 503", async () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    try {
      process.env["MUNOWATCH_API_KEY"] = "backup-failover-key";
      setSoftwatchBackupEnabledForTests(true);
      resetSoftwatchBackupForTests();
      resetStreamLinkCacheForTests();
      catalogCache.invalidate("munowatch:live:dashboard:v2");
      catalogCache.invalidate("munowatch:live:series-detail:v1:12639");

      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        // Primary MunoWatch API is down with HTTP 503
        if (url.startsWith("https://mumowatch.ai.studio")) {
          return new Response("<html><title>503 Server Error</title></html>", {
            status: 503,
            headers: { "content-type": "text/html" },
          });
        }
        if (url === "https://softwatch.ai.studio/dashboard") {
          return new Response(
            JSON.stringify({
              featured: [
                {
                  id: "67973",
                  title: "Craw",
                  poster: "https://apposters.b-cdn.net/laba/yo/naki/DHUq5242.jpg",
                  releaseYear: 2026,
                  genres: ["Featured"],
                  durationMinutes: 77,
                  quality: "1080p",
                  playingurl: "https://munotek-vault.b-cdn.net/ugmvs/ug2/CRAW FINALMOVIE 2k.mp4",
                },
              ],
              popularSeries: [
                {
                  id: "12639",
                  title: "Butterfly",
                  poster: "https://apposters.b-cdn.net/laba/yo/naki/Z8og3773.jpg",
                  releaseYear: 2026,
                  translator: "Vj Mox",
                  seasons: [
                    {
                      seasonNumber: 1,
                      episodes: [
                        {
                          id: "68025",
                          seriesId: "12639",
                          seasonNumber: 1,
                          episodeNumber: 1,
                          title: "Butterfly",
                          durationMinutes: 51,
                          videoUrl: "https://munotech3.b-cdn.net/gugwa/gugwa42/Butterfly Episode 1.mp4",
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://softwatch.ai.studio/series/12639") {
          return new Response(
            JSON.stringify({
              id: "12639",
              title: "Butterfly",
              poster: "https://apposters.b-cdn.net/laba/yo/naki/Z8og3773.jpg",
              translator: "Vj Mox",
              seasons: [
                {
                  seasonNumber: 1,
                  episodes: [
                    {
                      id: "68025",
                      seasonNumber: 1,
                      episodeNumber: 1,
                      title: "Butterfly Episode 1",
                      durationMinutes: 51,
                      videoUrl: "https://munotech3.b-cdn.net/gugwa/gugwa42/Butterfly Episode 1.mp4",
                    },
                    {
                      id: "68026",
                      seasonNumber: 1,
                      episodeNumber: 2,
                      title: "Butterfly Episode 2",
                      durationMinutes: 50,
                      videoUrl: "https://munotech3.b-cdn.net/gugwa/gugwa42/Butterfly Episode 2.mp4",
                    },
                  ],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      });

      // 1. Live catalog loads movies & series via SoftWatch failover
      const catalog = await loadLiveMunowatchCatalog();
      expect(catalog.movies.some((m) => m.munowatch_id === "67973" && m.title === "Craw")).toBe(true);
      expect(catalog.series.some((s) => s.title === "Butterfly")).toBe(true);

      // 2. Playback resolution returns percent-encoded BunnyCDN MP4 URL immediately during primary cooldown
      const playRes = await resolveMunowatchPlayRecord("67973", { forceRefresh: true });
      expect(playRes.entry?.resolvedUrl).toBe(
        "https://munotek-vault.b-cdn.net/ugmvs/ug2/CRAW%20FINALMOVIE%202k.mp4",
      );
      expect(playRes.entry?.format).toBe("mp4");

      // 3. Series detail returns exact episodes without duplicating Episode 1 under the container ID
      const seriesDetail = await fetchLiveMunowatchSeriesBySlugOrId("butterfly-mw-12639");
      expect(seriesDetail?.episodes).toHaveLength(2);
      expect(seriesDetail?.episodes.map((e) => e.munowatch_id)).toEqual(["68025", "68026"]);

      // 4. Even if SoftWatch live also fails, local snapshot JSON serves movie 67973 cleanly
      resetSoftwatchBackupForTests();
      resetStreamLinkCacheForTests();
      fetchMock.mockResolvedValue(new Response("503", { status: 503 }));
      const snapshotPlay = await resolveMunowatchPlayRecord("67973", { forceRefresh: true });
      expect(snapshotPlay.entry?.resolvedUrl).toBe(
        "https://munotek-vault.b-cdn.net/ugmvs/ug2/CRAW%20FINALMOVIE%202k.mp4",
      );
    } finally {
      catalogCache.invalidate("munowatch:live:dashboard:v2");
      catalogCache.invalidate("munowatch:live:series-detail:v1:12639");
      resetStreamLinkCacheForTests();
      resetSoftwatchBackupForTests();
      setSoftwatchBackupEnabledForTests(null);
      if (prevKey === undefined) delete process.env["MUNOWATCH_API_KEY"];
      else process.env["MUNOWATCH_API_KEY"] = prevKey;
    }
  });

  it("shares cached live search hits across media types and respects maxWaitMs without blocking", async () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    try {
      process.env["MUNOWATCH_API_KEY"] = "fast-search-key";
      catalogCache.invalidatePrefix("munowatch:live:search:");

      // 1. Single upstream fetch serves all, movie, and series filters from shared cache
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            movies: [{ id: "7001", title: "Spider-Man", vj: "VJ Junior" }],
            series: [{ id: "7002", title: "Spider-Man TAS", vj: "VJ Emmy", is_series: true }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const allHits = await searchLiveMunowatch("spider", "all");
      expect(allHits.movies).toHaveLength(1);
      expect(allHits.series).toHaveLength(1);

      const movieHits = await searchLiveMunowatch("spider", "movie");
      expect(movieHits.movies).toHaveLength(1);
      expect(movieHits.series).toHaveLength(0);

      const seriesHits = await searchLiveMunowatch("spider", "series");
      expect(seriesHits.movies).toHaveLength(0);
      expect(seriesHits.series).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 2. Slow upstream respects maxWaitMs immediately, then finishes warming cache in background
      let resolveSlow!: (res: Response) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveSlow = resolve;
          }),
      );

      const startedAt = Date.now();
      const timedOut = await searchLiveMunowatch("slowquery", "all", { maxWaitMs: 30 });
      expect(Date.now() - startedAt).toBeLessThan(250);
      expect(timedOut.movies).toHaveLength(0);
      expect(timedOut.series).toHaveLength(0);

      // Once upstream completes in background, subsequent search hits cache instantly
      resolveSlow(
        new Response(
          JSON.stringify({
            movies: [{ id: "7003", title: "Slow Query Hit", vj: "VJ Junior" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      await new Promise((r) => setTimeout(r, 25));

      const warmed = await searchLiveMunowatch("slowquery", "all", { maxWaitMs: 30 });
      expect(warmed.movies.map((m) => m.title)).toEqual(["Slow Query Hit"]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      catalogCache.invalidatePrefix("munowatch:live:search:");
      if (prevKey === undefined) delete process.env["MUNOWATCH_API_KEY"];
      else process.env["MUNOWATCH_API_KEY"] = prevKey;
    }
  });

  it("treats primary HTML 404 host outages as failover triggers instead of dead titles and rescues playback via SoftWatch", async () => {
    const prevKey = process.env["MUNOWATCH_API_KEY"];
    try {
      process.env["MUNOWATCH_API_KEY"] = "test-html404-key";
      setSoftwatchBackupEnabledForTests(true);
      resetSoftwatchBackupForTests();
      resetStreamLinkCacheForTests();
      clearMunowatchUnavailableCache();

      // HTML 404 page from a downed Cloud Run / AI Studio host is never a dead item
      expect(
        isMunowatchDeadItemResponse(
          404,
          "<html><head><title>404 Page not found</title></head><body><h1>Error: Page not found</h1></body></html>",
          "text/html; charset=UTF-8",
        ),
      ).toBe(false);

      const html404 = () =>
        new Response(
          "<html><head><title>404 Page not found</title></head><body><h1>Error: Page not found</h1></body></html>",
          { status: 404, headers: { "content-type": "text/html; charset=UTF-8" } },
        );

      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("mumowatch.ai.studio")) {
          return html404();
        }
        if (url === "https://softwatch.ai.studio/movie/68054/play") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://harvetz.b-cdn.net/hvt43/kai43/I.Nobody%20Part%201.mp4" },
          });
        }
        if (url === "https://softwatch.ai.studio/search?q=Nobody") {
          return new Response(
            JSON.stringify({
              movies: [
                {
                  id: "59250",
                  title: "Nobody",
                  translator: "VJ Junior",
                  videoUrl: "https://harvetz.b-cdn.net/hvt/Nobody.mp4",
                },
                {
                  id: "59251",
                  title: "Nobody 2",
                  translator: "VJ Emmy",
                  videoUrl: "https://harvetz.b-cdn.net/hvt/Nobody2.mp4",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "Not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      });

      // 1. Primary HTML 404 on /movie/68054/play fails over cleanly to SoftWatch without blacklisting 68054
      const playRes = await resolveMunowatchPlayRecord("68054", { forceRefresh: true });
      expect(playRes.entry?.resolvedUrl).toBe(
        "https://harvetz.b-cdn.net/hvt43/kai43/I.Nobody%20Part%201.mp4",
      );
      expect(isMunowatchMovieUnavailable("68054")).toBe(false);

      // 2. When an unknown ID is also missing on SoftWatch during HTML 404 primary outage, it does NOT blacklist as 404
      const missingRes = await resolveMunowatchPlayRecord("999999", { forceRefresh: true });
      expect(missingRes.entry).toBeNull();
      expect(missingRes.upstreamStatus).toBe(502);
      expect(isMunowatchMovieUnavailable("999999")).toBe(false);

      // 3. Strict title-based rescue finds exact match on SoftWatch and ignores partial/sequel titles
      const { resolveSoftwatchBackupPlayUrlByTitle } = await import("./softwatch-backup.server");
      const titleHit = await resolveSoftwatchBackupPlayUrlByTitle({
        title: "Nobody (2021)",
        vjName: "VJ Junior",
        mediaType: "movie",
        validateUrl: (u) => u.startsWith("https://"),
      });
      expect(titleHit?.resolvedUrl).toBe("https://harvetz.b-cdn.net/hvt/Nobody.mp4");
      expect(titleHit?.matchedId).toBe("59250");

      const wrongTitleHit = await resolveSoftwatchBackupPlayUrlByTitle({
        title: "Completely Different Film",
        mediaType: "movie",
        validateUrl: (u) => u.startsWith("https://"),
      });
      expect(wrongTitleHit).toBeNull();

      expect(fetchMock).toHaveBeenCalled();
    } finally {
      resetStreamLinkCacheForTests();
      resetSoftwatchBackupForTests();
      setSoftwatchBackupEnabledForTests(null);
      clearMunowatchUnavailableCache();
      if (prevKey === undefined) delete process.env["MUNOWATCH_API_KEY"];
      else process.env["MUNOWATCH_API_KEY"] = prevKey;
    }
  });

  it("stays strictly on SoftWatch backup in backup-primary mode without ever contacting primary MunoWatch", async () => {
    const { setSoftwatchBackupPrimaryModeForTests, isSoftwatchBackupPrimaryMode } = await import(
      "./munowatch.server"
    );
    try {
      setSoftwatchBackupEnabledForTests(true);
      setSoftwatchBackupPrimaryModeForTests(true);
      resetSoftwatchBackupForTests();
      resetStreamLinkCacheForTests();
      clearMunowatchUnavailableCache();

      expect(isSoftwatchBackupPrimaryMode()).toBe(true);

      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("mumowatch.ai.studio")) {
          throw new Error(`Primary MunoWatch should not be called in backup-primary mode: ${url}`);
        }
        if (url === "https://softwatch.ai.studio/movie/68054/play") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://harvetz.b-cdn.net/hvt43/kai43/I.Nobody%20Part%201.mp4" },
          });
        }
        if (url === "https://softwatch.ai.studio/search?q=nobody") {
          return new Response(
            JSON.stringify({
              movies: [{ id: "59250", title: "Nobody", translator: "VJ Junior" }],
              series: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "Not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      });

      const playRes = await resolveMunowatchPlayRecord("68054", { forceRefresh: true });
      expect(playRes.entry?.resolvedUrl).toBe(
        "https://harvetz.b-cdn.net/hvt43/kai43/I.Nobody%20Part%201.mp4",
      );

      // Missing ID returns null cleanly without touching primary MunoWatch or blacklisting the ID
      const missRes = await resolveMunowatchPlayRecord("888888", { forceRefresh: true });
      expect(missRes.entry).toBeNull();
      expect(isMunowatchMovieUnavailable("888888")).toBe(false);

      // Search goes straight to SoftWatch
      const searchRes = await searchLiveMunowatch("nobody", "movie");
      expect(searchRes.movies.some((m) => m.title === "Nobody")).toBe(true);

      // Assert zero primary MunoWatch calls occurred
      const primaryCalls = fetchMock.mock.calls.filter(([arg]) =>
        String(arg).includes("mumowatch.ai.studio"),
      );
      expect(primaryCalls).toHaveLength(0);
    } finally {
      catalogCache.invalidatePrefix("munowatch:live:search:");
      resetStreamLinkCacheForTests();
      resetSoftwatchBackupForTests();
      setSoftwatchBackupPrimaryModeForTests(null);
      setSoftwatchBackupEnabledForTests(null);
      clearMunowatchUnavailableCache();
    }
  });

  it("surfaces the full deep-sweep SoftWatch catalog (1,400+ movies, 400+ series) and resolves cold-start episode lookup & playback without prior series hydration", async () => {
    const { setSoftwatchBackupPrimaryModeForTests } = await import("./munowatch.server");
    const { fetchLiveMunowatchEpisodeById, lookupLiveMunowatchStreamRef, munowatchEpisodeUuid } =
      await import("./munowatch-live.server");
    try {
      setSoftwatchBackupEnabledForTests(true);
      setSoftwatchBackupPrimaryModeForTests(true);
      resetSoftwatchBackupForTests();
      resetStreamLinkCacheForTests();
      catalogCache.invalidate("munowatch:live:dashboard:v2");

      // Simulate offline live SoftWatch so the bundled full catalog index + snapshot serves everything
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("503", { status: 503 }));

      const catalog = await loadLiveMunowatchCatalog();
      expect(catalog.movies.length).toBeGreaterThanOrEqual(1400);
      expect(catalog.series.length).toBeGreaterThanOrEqual(400);

      // Multi-episode series must surface at the front with real episode_count > 1
      const multiEp = catalog.series.filter((s) => s.episode_count > 1);
      expect(multiEp.length).toBeGreaterThanOrEqual(300);
      const topSeries = catalog.series[0]!;
      expect(topSeries.episode_count).toBeGreaterThanOrEqual(13);

      // Individual episode IDs (e.g. 64481) must NOT leak as standalone movies or duplicate 1-episode series
      expect(catalog.movies.some((m) => m.munowatch_id === "64481")).toBe(false);
      expect(catalog.series.filter((s) => s.title === "Everybody Hates Chris")).toHaveLength(1);

      // Cold-start episode lookup & stream resolution MUST succeed directly from an episode UUID
      // even BEFORE the parent series detail page has ever been visited on this server instance!
      const ep1Uuid = munowatchEpisodeUuid("64481");
      const streamRef = await lookupLiveMunowatchStreamRef({ episodeId: ep1Uuid });
      expect(streamRef).not.toBeNull();
      expect(streamRef!.kind).toBe("episode");
      expect(streamRef!.munowatchId).toBe("64481");
      expect(streamRef!.playingurl).toMatch(/^https:\/\/.*\.mp4/i);

      const epDetail = await fetchLiveMunowatchEpisodeById(ep1Uuid);
      expect(epDetail).not.toBeNull();
      expect(epDetail!.munowatch_id).toBe("64481");
      expect(epDetail!.series.title).toBe("Everybody Hates Chris");
      expect(epDetail!.series.episodes).toHaveLength(13);
    } finally {
      catalogCache.invalidate("munowatch:live:dashboard:v2");
      catalogCache.invalidatePrefix("munowatch:live:series-detail:");
      resetStreamLinkCacheForTests();
      resetSoftwatchBackupForTests();
      setSoftwatchBackupPrimaryModeForTests(null);
      setSoftwatchBackupEnabledForTests(null);
    }
  });

  it("loads the full bundled SoftWatch series and movie catalog on serverless/edge runtimes with no local filesystem", async () => {
    const fsMod = await import("node:fs");
    const { setSoftwatchBackupPrimaryModeForTests } = await import("./munowatch.server");
    const existsSpy = vi.spyOn(fsMod.default, "existsSync").mockReturnValue(false);
    try {
      setSoftwatchBackupEnabledForTests(true);
      setSoftwatchBackupPrimaryModeForTests(true);
      resetSoftwatchBackupForTests();
      resetStreamLinkCacheForTests();
      catalogCache.invalidate("munowatch:live:dashboard:v2");

      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("503", { status: 503 }));

      const catalog = await loadLiveMunowatchCatalog();
      expect(catalog.movies.length).toBeGreaterThanOrEqual(1400);
      expect(catalog.series.length).toBeGreaterThanOrEqual(400);
      expect(catalog.series.filter((s) => s.episode_count > 1).length).toBeGreaterThanOrEqual(300);
    } finally {
      existsSpy.mockRestore();
      catalogCache.invalidate("munowatch:live:dashboard:v2");
      resetStreamLinkCacheForTests();
      resetSoftwatchBackupForTests();
      setSoftwatchBackupPrimaryModeForTests(null);
      setSoftwatchBackupEnabledForTests(null);
    }
  });

  it("allows real media filenames containing ellipsis (...) while still blocking redacted placeholder URLs and routes legacy non-CORS hosts via proxy", async () => {
    const { isSafeMunowatchMediaUrl, shouldProxyMunowatchMediaUrl } = await import(
      "./munowatch.server"
    );
    // Real working SoftWatch backup MP4 URLs with '...' in filenames must be accepted
    expect(
      isSafeMunowatchMediaUrl(
        "https://munotech2.b-cdn.net/af50/hger/TWELVE%20LEGENDS%201...vj%20baros.mp4",
      ),
    ).toBe(true);
    expect(
      isSafeMunowatchMediaUrl(
        "https://munotech3.b-cdn.net/mbaata/mbaata21/EP.13.%20Emperors%20Secret%20Army%20vj%20banks...END.mp4",
      ),
    ).toBe(true);

    // Masked/redacted placeholder URLs must still be rejected
    expect(isSafeMunowatchMediaUrl("https://munotek-vault.b-cdn.net/......")).toBe(false);
    expect(
      isSafeMunowatchMediaUrl("https://mumowatch.ai.studio/stream/67906?api_key=......"),
    ).toBe(false);
    expect(isSafeMunowatchMediaUrl("https://munotek-vault.b-cdn.net/.../video.mp4")).toBe(false);
    expect(isSafeMunowatchMediaUrl("https://munotek-vault.b-cdn.net/masked....mp4")).toBe(false);

    // BunnyCDN pull zones stay direct-eligible; legacy non-CORS / Referer-blocking hosts route through proxy first
    expect(shouldProxyMunowatchMediaUrl("https://munotech2.b-cdn.net/v/movie.mp4")).toBe(false);
    expect(shouldProxyMunowatchMediaUrl("https://act.iuk.mybluehost.me/v/movie.mp4")).toBe(true);
    expect(shouldProxyMunowatchMediaUrl("https://labamuno.com/v/movie.mp4")).toBe(true);
    expect(shouldProxyMunowatchMediaUrl("https://munoserver12.co/v/movie.mp4")).toBe(true);
    expect(shouldProxyMunowatchMediaUrl("https://munotech3.com/v/movie.mp4")).toBe(true);
  });

  it("automatically rescues dead-host SoftWatch backup movies (e.g. munoserver56.club) to a healthy .b-cdn.net copy", async () => {
    const { isSafeMunowatchMediaUrl } = await import("./munowatch.server");
    const { isKnownOfflineBackupMediaUrl, resolveSoftwatchBackupPlayUrl } = await import(
      "./softwatch-backup.server"
    );
    try {
      resetSoftwatchBackupForTests();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("503", { status: 503 }));

      expect(isKnownOfflineBackupMediaUrl("https://munoserver56.club/abc/movie.mp4")).toBe(true);
      expect(isKnownOfflineBackupMediaUrl("https://munotech2.b-cdn.net/abc/movie.mp4")).toBe(false);

      // Fountain of Youth ID 57036 points to offline munoserver56.club in the static index,
      // while ID 57178 has a healthy munotech2.b-cdn.net copy of the exact same title.
      const rescued = await resolveSoftwatchBackupPlayUrl("57036", isSafeMunowatchMediaUrl);
      expect(rescued).not.toBeNull();
      expect(rescued!.sourceEndpoint).toBe("/softwatch/alt-host-rescue");
      expect(rescued!.resolvedUrl).toContain(".b-cdn.net/");
      expect(isKnownOfflineBackupMediaUrl(rescued!.resolvedUrl)).toBe(false);
    } finally {
      resetSoftwatchBackupForTests();
    }
  });
});

