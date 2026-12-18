import { afterEach, describe, expect, it } from "vitest";
import {
  SCRPHD_CATALOG_PROVIDERS,
  detectStreamFormat,
  normalizeScrpHdCatalogPayload,
  normalizeScrpHdCatalogProvider,
  normalizeScrpHdDetailsPayload,
  normalizeScrpHdStreamPayload,
  sanitizePublicExternalUrl,
  validateScrpHdBaseUrl,
} from "@/lib/scrphd.server";
import { redactSecretsFromText } from "@/lib/env.server";
import { buildAvailablePlaybackSources } from "@/components/ms/PlaybackSourceSelector";

describe("Scrp HD URL & SSRF Validation", () => {
  it("accepts valid public HTTPS base URLs and strips trailing slashes", () => {
    expect(validateScrpHdBaseUrl("https://screenscapeapi.dev")).toBe("https://screenscapeapi.dev");
    expect(validateScrpHdBaseUrl("https://screenscapeapi.dev/")).toBe("https://screenscapeapi.dev");
    expect(validateScrpHdBaseUrl("https://api.example.org")).toBe("https://api.example.org");
  });

  it("rejects insecure, private, loopback, metadata, credentialed, or path-bearing base URLs", () => {
    expect(validateScrpHdBaseUrl("http://screenscapeapi.dev")).toBeNull();
    expect(validateScrpHdBaseUrl("https://localhost")).toBeNull();
    expect(validateScrpHdBaseUrl("https://127.0.0.1")).toBeNull();
    expect(validateScrpHdBaseUrl("https://169.254.169.254")).toBeNull();
    expect(validateScrpHdBaseUrl("https://10.0.0.5")).toBeNull();
    expect(validateScrpHdBaseUrl("https://192.168.1.1")).toBeNull();
    expect(validateScrpHdBaseUrl("https://172.16.0.10")).toBeNull();
    expect(validateScrpHdBaseUrl("https://user:pass@screenscapeapi.dev")).toBeNull();
    expect(validateScrpHdBaseUrl("https://screenscapeapi.dev/api/custom")).toBeNull();
    expect(validateScrpHdBaseUrl("javascript:alert(1)")).toBeNull();
  });

  it("sanitizes external media and poster URLs against XSS and SSRF", () => {
    expect(sanitizePublicExternalUrl("https://cdn.example.com/stream/master.m3u8")).toBe(
      "https://cdn.example.com/stream/master.m3u8",
    );
    expect(sanitizePublicExternalUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizePublicExternalUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizePublicExternalUrl("https://127.0.0.1/secret.mp4")).toBeNull();
    expect(sanitizePublicExternalUrl("https://169.254.169.254/latest/meta-data")).toBeNull();
    expect(sanitizePublicExternalUrl("http://localhost:8080/video.mp4")).toBeNull();
  });
});

describe("Scrp HD Provider Allowlist & Content Policy", () => {
  it("allows all 11 documented Movie & TV catalog providers", () => {
    expect(SCRPHD_CATALOG_PROVIDERS).toHaveLength(11);
    for (const provider of SCRPHD_CATALOG_PROVIDERS) {
      expect(normalizeScrpHdCatalogProvider(provider.id)).toBe(provider.id);
    }
  });

  it("blocks adult routes, YouTube downloader routes, path traversal, and unknown providers", () => {
    expect(normalizeScrpHdCatalogProvider("adult")).toBeNull();
    expect(normalizeScrpHdCatalogProvider("adult/xm")).toBeNull();
    expect(normalizeScrpHdCatalogProvider("adult/xs")).toBeNull();
    expect(normalizeScrpHdCatalogProvider("youtubes")).toBeNull();
    expect(normalizeScrpHdCatalogProvider("youtube")).toBeNull();
    expect(normalizeScrpHdCatalogProvider("castel")).toBeNull();
    expect(normalizeScrpHdCatalogProvider("../etc/passwd")).toBeNull();
    expect(normalizeScrpHdCatalogProvider("")).toBeNull();
  });
});

describe("Scrp HD Payload Normalizers", () => {
  it("detects HLS, DASH, MP4, and unknown stream formats", () => {
    expect(detectStreamFormat("https://cdn.example.com/index.m3u8?token=abc")).toBe("hls");
    expect(detectStreamFormat("https://cdn.example.com/manifest.mpd")).toBe("dash");
    expect(detectStreamFormat("https://cdn.example.com/movie-1080p.mp4")).toBe("mp4");
    expect(detectStreamFormat("https://cdn.example.com/stream/id123", "application/x-mpegurl")).toBe(
      "hls",
    );
    expect(detectStreamFormat("https://cdn.example.com/download/file")).toBe("unknown");
  });

  it("normalizes NetMirror and 4kHDHub catalog responses and filters unsafe URLs", () => {
    const netmirrorPayload = {
      success: true,
      data: [
        {
          id: "nm-101",
          title: "Inception",
          poster: "https://images.example.com/inception.jpg",
          year: "2010",
          type: "movie",
        },
        {
          id: "nm-102",
          title: "Unsafe Poster Item",
          poster: "javascript:alert(1)",
          year: "2024",
          type: "series",
        },
      ],
    };

    const nmResult = normalizeScrpHdCatalogPayload("netmirror", netmirrorPayload);
    expect(nmResult.items).toHaveLength(2);
    expect(nmResult.items[0]).toMatchObject({
      provider: "netmirror",
      providerId: "nm-101",
      title: "Inception",
      posterUrl: "https://images.example.com/inception.jpg",
      year: "2010",
    });
    expect(nmResult.items[1]?.posterUrl).toBeNull();

    const fourKPayload = {
      posts: [
        {
          title: "Dune Part Two 2160p",
          link: "https://4khdhub.example.com/dune-part-two",
          image: "https://cdn.example.com/dune.webp",
          formats: ["4K", "HDR10"],
        },
      ],
      hasNextPage: true,
    };
    const fourKResult = normalizeScrpHdCatalogPayload("4khdhub", fourKPayload);
    expect(fourKResult.hasNextPage).toBe(true);
    expect(fourKResult.items[0]).toMatchObject({
      provider: "4khdhub",
      title: "Dune Part Two 2160p",
      detailUrl: "https://4khdhub.example.com/dune-part-two",
      formats: ["4K", "HDR10"],
    });
  });

  it("normalizes details with seasons, episodes, and stream/download sources", () => {
    const payload = {
      title: "Dark",
      description: "A family saga with a supernatural twist.",
      poster: "https://cdn.example.com/dark.jpg",
      year: "2017",
      genres: ["Sci-Fi", "Thriller"],
      seasons: [{ id: "s1", name: "Season 1", link: "season-1" }],
      episodes: [
        { id: "ep1", title: "Secrets", season: 1, episode: 1, url: "https://cdn.example.com/ep1" },
      ],
      links: [
        { label: "1080p HLS", url: "https://cdn.example.com/dark-s1e1.m3u8", quality: "1080p" },
      ],
    };

    const details = normalizeScrpHdDetailsPayload("netmirror", payload, {
      providerId: "dark-1",
    });
    expect(details.title).toBe("Dark");
    expect(details.seasons).toHaveLength(1);
    expect(details.episodes).toHaveLength(1);
    expect(details.sources[0]).toMatchObject({
      url: "https://cdn.example.com/dark-s1e1.m3u8",
      format: "hls",
      playableInBrowser: true,
    });
  });

  it("normalizes Castel TMDB stream payloads and HubCloud extractor links", () => {
    const castelPayload = {
      success: true,
      streams: [
        {
          label: "Castel 1080p",
          url: "https://stream.example.com/550/master.m3u8",
          quality: "1080p",
        },
        {
          label: "Blocked Loopback",
          url: "https://127.0.0.1/internal.m3u8",
        },
      ],
      subtitles: [
        { label: "English", url: "https://subs.example.com/en.vtt", lang: "en" },
      ],
    };

    const normalized = normalizeScrpHdStreamPayload(castelPayload);
    expect(normalized.sources).toHaveLength(1);
    expect(normalized.sources[0]).toMatchObject({
      url: "https://stream.example.com/550/master.m3u8",
      format: "hls",
      playableInBrowser: true,
    });
    expect(normalized.subtitles).toEqual([
      { label: "English", url: "https://subs.example.com/en.vtt", lang: "en" },
    ]);
  });
});

describe("Scrp HD Secret Redaction & Source Switcher Integration", () => {
  const originalKey = process.env["SCRAPERAPI_KEY"];

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env["SCRAPERAPI_KEY"];
    } else {
      process.env["SCRAPERAPI_KEY"] = originalKey;
    }
  });

  it("redacts SCRAPERAPI_KEY from server error text", () => {
    process.env["SCRAPERAPI_KEY"] = "scrp_live_secret_token_987654321";
    const redacted = redactSecretsFromText(
      "Upstream failed with header x-api-key=scrp_live_secret_token_987654321",
    );
    expect(redacted).not.toContain("scrp_live_secret_token_987654321");
    expect(redacted).toContain("[REDACTED]");
  });

  it("exposes Scrp HD in playback sources only when enabled and server key is configured", () => {
    const enabledSources = buildAvailablePlaybackSources({
      primaryLabel: "MovieStream HD",
      hasPrimarySource: true,
      contentType: "movie",
      tmdbId: 550,
      riveConfig: null,
      vidsrcConfig: null,
      scrpHdConfig: {
        provider: "scrphd",
        label: "Scrp HD",
        enabled: true,
        movieEnabled: true,
        tvEnabled: true,
        downloadsEnabled: true,
        apiKeyConfigured: true,
        defaultCatalogProvider: "netmirror",
        providers: SCRPHD_CATALOG_PROVIDERS,
      },
    });
    expect(enabledSources.map((s) => s.id)).toEqual(["primary", "scrphd"]);

    const unconfiguredSources = buildAvailablePlaybackSources({
      primaryLabel: "MovieStream HD",
      hasPrimarySource: true,
      contentType: "movie",
      tmdbId: 550,
      riveConfig: null,
      vidsrcConfig: null,
      scrpHdConfig: {
        provider: "scrphd",
        label: "Scrp HD",
        enabled: true,
        movieEnabled: true,
        tvEnabled: true,
        downloadsEnabled: true,
        apiKeyConfigured: false,
        defaultCatalogProvider: "netmirror",
        providers: SCRPHD_CATALOG_PROVIDERS,
      },
    });
    expect(unconfiguredSources.map((s) => s.id)).toEqual(["primary"]);
  });
});
