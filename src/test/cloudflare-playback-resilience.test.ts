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

  it("uses 10 MB Range chunks on Cloudflare Workers and 3.5 MB on Node/Vercel", async () => {
    const nodeRange = boundMunowatchProxyRange("bytes=1000000-");
    expect(nodeRange).toBe(`bytes=1000000-${1_000_000 + 3_670_016 - 1}`);

    await withWorkersUserAgent(() => {
      const workersRange = boundMunowatchProxyRange("bytes=1000000-");
      expect(workersRange).toBe(`bytes=1000000-${1_000_000 + 10 * 1024 * 1024 - 1}`);
      expect(boundMunowatchProxyRange("bytes=0-")).toBe(`bytes=0-${64 * 1024 - 1}`);
    });
  });

  it("passes an AbortSignal with timeout to fetchMunowatchMediaSafe so stalled origins never hang indefinitely", async () => {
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
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
