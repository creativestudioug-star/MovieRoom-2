import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOME_CACHE_CONTROL,
  HOME_CACHE_TAG,
  HOME_REVALIDATE_SECONDS,
  HOME_SWR_SECONDS,
  IsrTaggedStore,
  MOVIE_CACHE_CONTROL,
  MOVIE_REVALIDATE_SECONDS,
  MOVIE_SWR_SECONDS,
  isAllowedRevalidationTag,
  movieCacheTag,
} from "@/lib/movie-isr.server";
import { applyResponseCachePolicy } from "@/server";

describe("movie ISR data layer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses 3600s home and 86400s movie detail revalidation settings", () => {
    expect(HOME_REVALIDATE_SECONDS).toBe(3600);
    expect(HOME_SWR_SECONDS).toBe(86400);
    expect(MOVIE_REVALIDATE_SECONDS).toBe(86400);
    expect(MOVIE_SWR_SECONDS).toBe(604800);
    expect(HOME_CACHE_CONTROL).toBe("public, s-maxage=3600, stale-while-revalidate=86400");
    expect(MOVIE_CACHE_CONTROL).toBe("public, s-maxage=86400, stale-while-revalidate=604800");
  });

  it("deduplicates concurrent identical fetches and caches hits within the revalidation window", async () => {
    const store = new IsrTaggedStore();
    let upstreamCalls = 0;
    const loader = async () => {
      upstreamCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { id: "uuid-1", slug: "demo-mw-101", title: "Demo Movie" };
    };

    const [a, b, c] = await Promise.all([
      store.getOrLoad(loader, {
        key: "isr:movie:demo-mw-101",
        revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
        staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
        tags: [movieCacheTag("demo-mw-101")],
        deriveTags: (m) => [movieCacheTag(m.id)],
      }),
      store.getOrLoad(loader, {
        key: "isr:movie:demo-mw-101",
        revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
        staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
        tags: [movieCacheTag("demo-mw-101")],
        deriveTags: (m) => [movieCacheTag(m.id)],
      }),
      store.getOrLoad(loader, {
        key: "isr:movie:demo-mw-101",
        revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
        staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
        tags: [movieCacheTag("demo-mw-101")],
        deriveTags: (m) => [movieCacheTag(m.id)],
      }),
    ]);

    expect(a.title).toBe("Demo Movie");
    expect(b.title).toBe("Demo Movie");
    expect(c.title).toBe("Demo Movie");
    expect(upstreamCalls).toBe(1);

    // Subsequent sequential call inside 24h window hits cache without calling upstream
    const d = await store.getOrLoad(loader, {
      key: "isr:movie:demo-mw-101",
      revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
      staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
      tags: [movieCacheTag("demo-mw-101")],
    });
    expect(d.title).toBe("Demo Movie");
    expect(upstreamCalls).toBe(1);
  });

  it("never caches failed upstream responses and serves stale data when available", async () => {
    vi.useFakeTimers();
    const store = new IsrTaggedStore();

    // 1. Cold transient error must throw and must NOT be cached
    let attempt = 0;
    const coldFailLoader = async () => {
      attempt += 1;
      throw new Error("Upstream 503");
    };
    await expect(
      store.getOrLoad(coldFailLoader, {
        key: "isr:movie:flaky",
        revalidateSeconds: 60,
        staleWhileRevalidateSeconds: 300,
        tags: ["movie-flaky"],
      }),
    ).rejects.toThrow("Upstream 503");
    expect(attempt).toBe(1);

    // 2. Subsequent call retries upstream immediately (error was not cached)
    const recovered = await store.getOrLoad(async () => ({ title: "Recovered" }), {
      key: "isr:movie:flaky",
      revalidateSeconds: 60,
      staleWhileRevalidateSeconds: 300,
      tags: ["movie-flaky"],
    });
    expect(recovered.title).toBe("Recovered");

    // 3. Advance past fresh + SWR window, then fail upstream -> serves stale snapshot
    vi.advanceTimersByTime(400_000);
    const staleFallback = await store.getOrLoad(
      async () => {
        throw new Error("Transient timeout");
      },
      {
        key: "isr:movie:flaky",
        revalidateSeconds: 60,
        staleWhileRevalidateSeconds: 300,
        tags: ["movie-flaky"],
        fallbackToStaleOnError: true,
      },
    );
    expect(staleFallback.title).toBe("Recovered");
  });

  it("does not cache null movie responses", async () => {
    const store = new IsrTaggedStore();
    let calls = 0;
    const loader = async () => {
      calls += 1;
      return calls === 1 ? null : { title: "Now Available" };
    };

    const first = await store.getOrLoad(loader, {
      key: "isr:movie:missing",
      revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
      staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
      tags: ["movie-missing"],
      shouldCache: (v) => v !== null,
    });
    const second = await store.getOrLoad(loader, {
      key: "isr:movie:missing",
      revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
      staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
      tags: ["movie-missing"],
      shouldCache: (v) => v !== null,
    });

    expect(first).toBeNull();
    expect(second?.title).toBe("Now Available");
    expect(calls).toBe(2);
  });

  it("invalidates only entries matching the requested cache tag", async () => {
    const store = new IsrTaggedStore();
    let homeCalls = 0;
    let movie1Calls = 0;
    let movie2Calls = 0;

    await store.getOrLoad(async () => ({ v: ++homeCalls }), {
      key: "isr:home:v7",
      revalidateSeconds: HOME_REVALIDATE_SECONDS,
      staleWhileRevalidateSeconds: HOME_SWR_SECONDS,
      tags: [HOME_CACHE_TAG],
    });
    await store.getOrLoad(async () => ({ id: "101", v: ++movie1Calls }), {
      key: "isr:movie:one",
      revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
      staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
      tags: ["movie-one"],
      deriveTags: (m) => [movieCacheTag(m.id)],
    });
    await store.getOrLoad(async () => ({ id: "202", v: ++movie2Calls }), {
      key: "isr:movie:two",
      revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
      staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
      tags: ["movie-two"],
      deriveTags: (m) => [movieCacheTag(m.id)],
    });

    expect(store.revalidateTag("movie-101")).toBe(1);

    const homeAfter = await store.getOrLoad(async () => ({ v: ++homeCalls }), {
      key: "isr:home:v7",
      revalidateSeconds: HOME_REVALIDATE_SECONDS,
      staleWhileRevalidateSeconds: HOME_SWR_SECONDS,
      tags: [HOME_CACHE_TAG],
    });
    const m1After = await store.getOrLoad(async () => ({ id: "101", v: ++movie1Calls }), {
      key: "isr:movie:one",
      revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
      staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
      tags: ["movie-one"],
      deriveTags: (m) => [movieCacheTag(m.id)],
    });
    const m2After = await store.getOrLoad(async () => ({ id: "202", v: ++movie2Calls }), {
      key: "isr:movie:two",
      revalidateSeconds: MOVIE_REVALIDATE_SECONDS,
      staleWhileRevalidateSeconds: MOVIE_SWR_SECONDS,
      tags: ["movie-two"],
      deriveTags: (m) => [movieCacheTag(m.id)],
    });

    expect(homeAfter.v).toBe(1);
    expect(m1After.v).toBe(2);
    expect(m2After.v).toBe(1);
  });

  it("allowlists only home-rows and movie-<id> revalidation tags", () => {
    expect(isAllowedRevalidationTag("home-rows")).toBe(true);
    expect(isAllowedRevalidationTag("movie-12345")).toBe(true);
    expect(isAllowedRevalidationTag("movie-inception-mw-101")).toBe(true);
    expect(isAllowedRevalidationTag("*")).toBe(false);
    expect(isAllowedRevalidationTag("admin-users")).toBe(false);
    expect(isAllowedRevalidationTag("movie-../secret")).toBe(false);
  });
});

describe("applyResponseCachePolicy ISR HTTP headers", () => {
  it("applies 1h s-maxage / 24h SWR on production home page", () => {
    const req = new Request("https://moviestream.uk/");
    const res = new Response("<html></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    const out = applyResponseCachePolicy(req, res);
    expect(out.headers.get("cache-control")).toBe(
      "public, s-maxage=3600, stale-while-revalidate=86400",
    );
    expect(out.headers.get("cdn-cache-control")).toBe(
      "public, s-maxage=3600, stale-while-revalidate=86400",
    );
  });

  it("applies 24h s-maxage / 7d SWR on production movie detail page", () => {
    const req = new Request("http://127.0.0.1:3000/movie/demo-mw-101", {
      headers: { Host: "moviestream.uk" },
    });
    const res = new Response("<html></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    const out = applyResponseCachePolicy(req, res);
    expect(out.headers.get("cache-control")).toBe(
      "public, s-maxage=86400, stale-while-revalidate=604800",
    );
    expect(out.headers.get("cdn-cache-control")).toBe(
      "public, s-maxage=86400, stale-while-revalidate=604800",
    );
  });

  it("never applies public cache headers to 404 responses or /api/revalidate", () => {
    const notFoundReq = new Request("https://moviestream.uk/movie/missing-999");
    const notFoundRes = new Response("<html>404</html>", {
      status: 404,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    const notFoundOut = applyResponseCachePolicy(notFoundReq, notFoundRes);
    expect(notFoundOut.headers.get("cache-control")).toBeNull();

    const revalReq = new Request("https://moviestream.uk/api/revalidate", { method: "POST" });
    const revalRes = new Response('{"ok":true}', {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const revalOut = applyResponseCachePolicy(revalReq, revalRes);
    expect(revalOut.headers.get("cache-control")).toContain("no-store");
  });
});
