import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  boundMunowatchProxyRange,
  fetchMunowatchMediaSafe,
} from "../lib/munowatch.server";
import {
  getOrResolveCachedStreamLink,
  resetStreamLinkCacheForTests,
} from "../lib/stream-link-cache.server";

function withWorkersUserAgent<T>(fn: () => T | Promise<T>): Promise<T> {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Cloudflare-Workers" },
  });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (originalNavigator) {
        Object.defineProperty(globalThis, "navigator", originalNavigator);
      } else {
        delete (globalThis as Record<string, unknown>)["navigator"];
      }
    });
}

describe("Cloudflare Workers playback resilience", () => {
  beforeEach(() => {
    resetStreamLinkCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetStreamLinkCacheForTests();
  });

  it("does not share inFlight Promises across concurrent requests on Cloudflare Workers", async () => {
    await withWorkersUserAgent(async () => {
      let calls = 0;
      const fetcher = async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return {
          resolvedUrl: `https://munotech3.b-cdn.net/movies/test-${calls}.mp4`,
          expiresAtMs: Date.now() + 600_000,
        };
      };

      const [r1, r2] = await Promise.all([
        getOrResolveCachedStreamLink({
          movieId: "cf-worker-test-1",
          fetcher,
          validateUrl: (u) => u.startsWith("https://"),
        }),
        getOrResolveCachedStreamLink({
          movieId: "cf-worker-test-1",
          fetcher,
          validateUrl: (u) => u.startsWith("https://"),
        }),
      ]);

      expect(r1.entry?.resolvedUrl).toBeTruthy();
      expect(r2.entry?.resolvedUrl).toBeTruthy();
      expect(calls).toBe(2);
      expect(r1.cacheStatus).toBe("miss");
      expect(r2.cacheStatus).toBe("miss");
    });
  });

  it("uses progressive play-as-it-loads Range chunks (64 KB probe, 4 MB startup, 10 MB progressive & EOF moov)", async () => {
    expect(boundMunowatchProxyRange("bytes=0-")).toBe(`bytes=0-${64 * 1024 - 1}`);
    expect(boundMunowatchProxyRange("bytes=1000000-")).toBe(`bytes=1000000-${1_000_000 + 4 * 1024 * 1024 - 1}`);
    expect(boundMunowatchProxyRange("bytes=25000000-")).toBe(`bytes=25000000-${25_000_000 + 10 * 1024 * 1024 - 1}`);

    await withWorkersUserAgent(() => {
      expect(boundMunowatchProxyRange("bytes=0-")).toBe(`bytes=0-${64 * 1024 - 1}`);
      expect(boundMunowatchProxyRange("bytes=40-")).toBe(`bytes=40-${40 + 4 * 1024 * 1024 - 1}`);
      expect(boundMunowatchProxyRange("bytes=25000000-")).toBe(`bytes=25000000-${25_000_000 + 10 * 1024 * 1024 - 1}`);
      expect(boundMunowatchProxyRange("bytes=1955642303-")).toBe(
        `bytes=1955642303-${1_955_642_303 + 10 * 1024 * 1024 - 1}`,
      );
    });
  });

  it("uses a headers-only AbortSignal timeout in fetchMunowatchMediaSafe so stalled origins fail fast without aborting active streams", async () => {
    const originalFetch = globalThis.fetch;
    let capturedSignal: AbortSignal | undefined;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Response("ok", {
        status: 206,
        headers: { "content-type": "video/mp4" },
      });
    }) as unknown as typeof fetch;

    try {
      const ac = new AbortController();
      const res = await fetchMunowatchMediaSafe(
        "https://munotech3.b-cdn.net/movies/sample.mp4",
        { Range: "bytes=0-65535" },
        ac.signal,
        "GET",
      );
      expect(res.status).toBe(206);
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal).not.toBe(ac.signal);
      expect(capturedSignal?.aborted).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
