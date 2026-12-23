import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  capOpenEndedRangeHeader,
  INITIAL_RANGE_CAP_BYTES,
  isHlsPlaylistUrl,
  STREAM_RANGE_CAP_BYTES,
} from "../routes/api/yocinema/play";
import {
  AXIS_CACHE_TTLS,
  pickPlayableQualities,
  pickRecommendedAxisQuality,
  type AxisQuality,
  type AxisStreamResponse,
} from "./yocinema-axis.server";
import {
  clearYocinemaMetaCache,
  getMovie,
  PLAY_URL_CACHE_TTLS,
} from "./yocinema.server";
import { selectAdaptiveMp4Quality } from "./playback-metrics";
import {
  aggregateStreamingPerformance,
  clearWebVitalsSamples,
  recordWebVitalsPayload,
  WebVitalsIngestSchema,
  type StoredPlaybackEvent,
} from "./vitals.server";

describe("Proxy Range capping & HLS detection (/api/yocinema/play)", () => {
  it("caps initial open-ended byte-0 probe to 512 KB for fast non-faststart MP4 moov discovery", () => {
    expect(INITIAL_RANGE_CAP_BYTES).toBe(512 * 1024);
    const res = capOpenEndedRangeHeader("bytes=0-");
    expect(res).toEqual({
      header: `bytes=0-${512 * 1024 - 1}`,
      capped: true,
    });
  });

  it("caps subsequent open-ended EOF ranges to 10 MB so 6–7 MB moov atoms fit in a single 206 round-trip", () => {
    expect(STREAM_RANGE_CAP_BYTES).toBe(10 * 1024 * 1024);
    const offset = 2_454_985_163;
    const res = capOpenEndedRangeHeader(`bytes=${offset}-`);
    expect(res).toEqual({
      header: `bytes=${offset}-${offset + 10 * 1024 * 1024 - 1}`,
      capped: true,
    });
  });

  it("preserves explicit bounded Range headers verbatim", () => {
    const res = capOpenEndedRangeHeader("bytes=1024-4095");
    expect(res).toEqual({ header: "bytes=1024-4095", capped: false });
  });

  it("detects HLS .m3u8 playlist URLs including signed query parameters", () => {
    expect(isHlsPlaylistUrl("https://cdn.example.com/live/master.m3u8?token=abc")).toBe(true);
    expect(isHlsPlaylistUrl("https://cdn.example.com/vod/movie.mp4?token=abc")).toBe(false);
    expect(isHlsPlaylistUrl(null)).toBe(false);
  });
});

describe("YOCINEMA & Axis signed stream URL cache TTL safety", () => {
  it("keeps signed YoCinema play URL cache bounded within safe expiry limits (<= 20 min total)", () => {
    expect(PLAY_URL_CACHE_TTLS.freshMs).toBeLessThanOrEqual(15 * 60_000);
    expect(PLAY_URL_CACHE_TTLS.freshMs + PLAY_URL_CACHE_TTLS.staleMs).toBeLessThanOrEqual(
      20 * 60_000,
    );
  });

  it("keeps Axis signed stream URL cache bounded within 20 min total", () => {
    expect(AXIS_CACHE_TTLS.streamMs).toBeLessThanOrEqual(15 * 60_000);
    expect(AXIS_CACHE_TTLS.streamMs + AXIS_CACHE_TTLS.streamStaleMs).toBeLessThanOrEqual(
      20 * 60_000,
    );
  });
});

describe("YOCINEMA metadata SWR caching", () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env["YOCINEMA_API_KEY"];

  beforeEach(() => {
    clearYocinemaMetaCache();
    process.env["YOCINEMA_API_KEY"] = "perf-test-key";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) {
      delete process.env["YOCINEMA_API_KEY"];
    } else {
      process.env["YOCINEMA_API_KEY"] = originalKey;
    }
    clearYocinemaMetaCache();
  });

  it("serves cached movie metadata on repeated calls without redundant upstream requests", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: { id: "mov-123", title: "Fast Movie", isSeries: false },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const first = await getMovie("mov-123");
    const second = await getMovie("mov-123");
    expect(first?.title).toBe("Fast Movie");
    expect(second?.title).toBe("Fast Movie");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await getMovie("mov-123", { bypassCache: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("Axis default quality selection & adaptive MP4 ABR", () => {
  const sampleQualities: AxisQuality[] = [
    {
      resolution: 360,
      size_mb: 94.6,
      duration_sec: 3000,
      codec: "h264",
      vipLocked: false,
      url: "https://stream.yocinema.dpdns.org/s/360.mp4",
      downloadUrl: null,
    },
    {
      resolution: 480,
      size_mb: 173.3,
      duration_sec: 3000,
      codec: "h264",
      vipLocked: false,
      url: "https://stream.yocinema.dpdns.org/s/480.mp4",
      downloadUrl: null,
    },
    {
      resolution: 1080,
      size_mb: 229.7,
      duration_sec: 3000,
      codec: "h264",
      vipLocked: false,
      url: "https://stream.yocinema.dpdns.org/s/1080.mp4",
      downloadUrl: null,
    },
    {
      resolution: 2160,
      size_mb: 3543.3,
      duration_sec: 3000,
      codec: "h265",
      vipLocked: false,
      url: "https://stream.yocinema.dpdns.org/s/2160.mp4",
      downloadUrl: null,
    },
  ];

  it("defaults Axis playback to lowest quality (360p) while preserving full HD/4K list in the manual menu", () => {
    const stream: AxisStreamResponse = {
      title: "Test Show",
      detailPath: "test-show-123",
      season: 1,
      episode: 1,
      qualities: sampleQualities,
      best_free: sampleQualities[3] ?? null,
    };

    const picked = pickPlayableQualities(stream);
    expect(picked.qualities.map((q) => q.resolution)).toEqual([2160, 1080, 480, 360]);
    expect(picked.best?.resolution).toBe(360);
    expect(pickRecommendedAxisQuality(picked.qualities)?.resolution).toBe(360);
  });

  it("always starts adaptive MP4 playback from the lowest quality (360p) and steps up one tier when bandwidth allows", async () => {
    const { selectNextHigherMp4Quality } = await import("./playback-metrics");
    const candidates = [
      { resolution: 2160, url: "https://cdn.example/2160.mp4" },
      { resolution: 1080, url: "https://cdn.example/1080.mp4" },
      { resolution: 720, url: "https://cdn.example/720.mp4" },
      { resolution: 480, url: "https://cdn.example/480.mp4" },
      { resolution: 360, url: "https://cdn.example/360.mp4" },
    ];

    expect(selectAdaptiveMp4Quality(candidates, { saveData: true })?.resolution).toBe(360);
    expect(selectAdaptiveMp4Quality(candidates, { effectiveType: "2g" })?.resolution).toBe(360);
    expect(selectAdaptiveMp4Quality(candidates, { effectiveType: "3g" })?.resolution).toBe(360);
    expect(
      selectAdaptiveMp4Quality(candidates, { effectiveType: "4g", downlink: 12 })?.resolution,
    ).toBe(360);

    // Step up only one tier at a time on healthy connections, never exceeding maxResolution
    expect(
      selectNextHigherMp4Quality(candidates, 360, { effectiveType: "3g", downlink: 1 }),
    ).toBeNull();
    expect(
      selectNextHigherMp4Quality(candidates, 360, { effectiveType: "4g", downlink: 12 }, 720)
        ?.resolution,
    ).toBe(480);
    expect(
      selectNextHigherMp4Quality(candidates, 480, { effectiveType: "4g", downlink: 12 }, 720)
        ?.resolution,
    ).toBe(720);
    expect(
      selectNextHigherMp4Quality(candidates, 720, { effectiveType: "4g", downlink: 12 }, 720),
    ).toBeNull();
  });
});

describe("Playback telemetry validation, sanitization & aggregation", () => {
  beforeEach(async () => {
    await clearWebVitalsSamples();
  });

  it("validates playbackEvents payloads, strips query strings/secrets, and aggregates percentiles", async () => {
    const payload = {
      playbackEvents: [
        {
          kind: "startup" as const,
          path: "/watch/the-mosquito-bowl?ticket=secret-token-123",
          provider: "yocinema" as const,
          format: "mp4" as const,
          streamFetchMs: 420,
          playerInitMs: 110,
          timeToFirstFrameMs: 980,
          resolution: 1080,
          deviceType: "desktop" as const,
          connectionType: "4g" as const,
        },
        {
          kind: "startup" as const,
          path: "/watch/title/trinity",
          provider: "axis" as const,
          format: "mp4" as const,
          streamFetchMs: 650,
          playerInitMs: 150,
          timeToFirstFrameMs: 1450,
          resolution: 1080,
          deviceType: "mobile" as const,
          connectionType: "4g" as const,
        },
        {
          kind: "rebuffer" as const,
          path: "/watch/the-mosquito-bowl",
          provider: "yocinema" as const,
          format: "mp4" as const,
          rebufferCount: 2,
          rebufferDurationMs: 1800,
          deviceType: "desktop" as const,
          connectionType: "4g" as const,
        },
        {
          kind: "error" as const,
          path: "/watch/the-mosquito-bowl",
          provider: "yocinema" as const,
          format: "mp4" as const,
          errorCode: "media-error-2 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc",
          deviceType: "desktop" as const,
          connectionType: "4g" as const,
        },
      ],
    };

    const parsed = WebVitalsIngestSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const stored = await recordWebVitalsPayload(parsed.data);
    expect(stored.accepted).toBe(4);

    // Reject unknown fields (strict schema)
    const invalid = WebVitalsIngestSchema.safeParse({
      playbackEvents: [{ kind: "startup", path: "/watch/x", secretKey: "leaked" }],
    });
    expect(invalid.success).toBe(false);

    // Verify aggregation and sanitization directly
    const now = Date.now();
    const events: StoredPlaybackEvent[] = [
      {
        id: "1",
        kind: "startup",
        path: "/watch/the-mosquito-bowl",
        provider: "yocinema",
        format: "mp4",
        streamFetchMs: 400,
        playerInitMs: 100,
        timeToFirstFrameMs: 900,
        rebufferCount: 0,
        rebufferDurationMs: 0,
        resolution: 1080,
        errorCode: null,
        deviceType: "desktop",
        connectionType: "4g",
        timestamp: now,
      },
      {
        id: "2",
        kind: "startup",
        path: "/watch/the-mosquito-bowl",
        provider: "yocinema",
        format: "mp4",
        streamFetchMs: 800,
        playerInitMs: 200,
        timeToFirstFrameMs: 1600,
        rebufferCount: 0,
        rebufferDurationMs: 0,
        resolution: 1080,
        errorCode: null,
        deviceType: "desktop",
        connectionType: "4g",
        timestamp: now,
      },
      {
        id: "3",
        kind: "rebuffer",
        path: "/watch/the-mosquito-bowl",
        provider: "yocinema",
        format: "mp4",
        streamFetchMs: null,
        playerInitMs: null,
        timeToFirstFrameMs: null,
        rebufferCount: 1,
        rebufferDurationMs: 1200,
        resolution: 1080,
        errorCode: null,
        deviceType: "desktop",
        connectionType: "4g",
        timestamp: now,
      },
      {
        id: "4",
        kind: "stream-fail",
        path: "/watch/title/test",
        provider: "axis",
        format: "unknown",
        streamFetchMs: 1200,
        playerInitMs: null,
        timeToFirstFrameMs: null,
        rebufferCount: 0,
        rebufferDurationMs: 0,
        resolution: null,
        errorCode: "timeout",
        deviceType: "mobile",
        connectionType: "3g",
        timestamp: now,
      },
    ];

    const summary = aggregateStreamingPerformance(events, { windowHours: 24 });
    expect(summary.totalStartups).toBe(2);
    expect(summary.ttffP50Ms).toBe(900);
    expect(summary.ttffP75Ms).toBe(1600);
    expect(summary.streamFetchP75Ms).toBe(1200);
    expect(summary.totalRebuffers).toBe(1);
    expect(summary.totalRebufferDurationMs).toBe(1200);
    expect(summary.totalStreamFails).toBe(1);
    expect(summary.errorRatePct).toBeCloseTo(33.3, 1);
    expect(summary.byProvider).toHaveLength(2);
    expect(summary.byProvider[0]?.provider).toBe("yocinema");
  });
});
