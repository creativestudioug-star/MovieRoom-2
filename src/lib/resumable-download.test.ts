import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalSupabaseClient } from "@/integrations/supabase/local-client";
import { shouldRedirectToCdnEdge } from "@/routes/api/yocinema/play";
import {
  invalidateYocinemaDownloadRedirect,
  isSafePublicDownloadRedirectUrl,
  serveDownloadRequest,
} from "./download.server";
import {
  appendProxyParam,
  buildDownloadId,
  classifyDownloadError,
  DOWNLOAD_CHUNK_BYTES,
  downloadManager,
  getMaxBlobFallbackBytes,
  isRetryableDownloadStatus,
  isVisibleInActiveDownloads,
  parseContentRangeTotal,
} from "./download-manager";

const TEST_DB_FILE = path.join("/tmp", "moviestream-resumable-dl-test-db.json");

function createTestAdmin() {
  return createLocalSupabaseClient() as unknown as Parameters<typeof serveDownloadRequest>[1];
}

// Minimal in-memory IndexedDB shim so we can test the real chunked Range resume loop in Node/Vitest
function installInMemoryIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>([
    ["records", new Map()],
    ["chunks", new Map()],
  ]);

  function makeReq<T>(value: T): IDBRequest<T> {
    const req: Record<string, unknown> = { result: value, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      if (typeof req["onsuccess"] === "function") (req["onsuccess"] as () => void)();
    });
    return req as unknown as IDBRequest<T>;
  }

  const fakeDb = {
    objectStoreNames: { contains: (n: string) => stores.has(n) },
    createObjectStore: (n: string) => {
      if (!stores.has(n)) stores.set(n, new Map());
      return { createIndex: () => {} };
    },
    transaction: (storeName: string) => {
      const map = stores.get(storeName)!;
      const tx: Record<string, unknown> = { oncomplete: null, onerror: null, error: null };
      const completeSoon = () => {
        queueMicrotask(() => {
          if (typeof tx["oncomplete"] === "function") (tx["oncomplete"] as () => void)();
        });
      };
      tx["objectStore"] = () => ({
        put: (val: Record<string, unknown>) => {
          const key = String(val["id"] ?? val["key"]);
          map.set(key, val);
          completeSoon();
        },
        get: (key: string) => makeReq(map.get(String(key))),
        delete: (key: string) => {
          map.delete(String(key));
          completeSoon();
        },
        getAll: () => makeReq([...map.values()]),
        index: () => ({
          getAll: (downloadId: string) =>
            makeReq(
              [...map.values()].filter(
                (v) => (v as Record<string, unknown>)["downloadId"] === downloadId,
              ),
            ),
          getAllKeys: (range: { onlyValue?: string }) =>
            makeReq(
              [...map.entries()]
                .filter(([, v]) => (v as Record<string, unknown>)["downloadId"] === range.onlyValue)
                .map(([k]) => k),
            ),
          openKeyCursor: (range: { onlyValue?: string }) => {
            const keys = [...map.entries()]
              .filter(([, v]) => (v as Record<string, unknown>)["downloadId"] === range.onlyValue)
              .map(([k]) => k);
            let idx = 0;
            const req: Record<string, unknown> = { result: null, onsuccess: null };
            const step = () => {
              if (idx < keys.length) {
                req["result"] = {
                  primaryKey: keys[idx],
                  continue: () => {
                    idx += 1;
                    queueMicrotask(step);
                  },
                };
              } else {
                req["result"] = null;
                completeSoon();
              }
              if (typeof req["onsuccess"] === "function") (req["onsuccess"] as () => void)();
            };
            queueMicrotask(step);
            return req;
          },
        }),
      });
      return tx;
    },
  };

  (globalThis as Record<string, unknown>)["IDBKeyRange"] = {
    only: (val: string) => ({ onlyValue: val }),
  };
  (globalThis as Record<string, unknown>)["indexedDB"] = {
    open: () => makeReq(fakeDb),
  };
}

describe("CDN 302 edge redirect forwarding", () => {
  const originalDbFile = process.env["MOVIESTREAM_LOCAL_DB_FILE"];
  const originalYoKey = process.env["YOCINEMA_API_KEY"];
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env["MOVIESTREAM_LOCAL_DB_FILE"] = TEST_DB_FILE;
    process.env["YOCINEMA_API_KEY"] = "test-yocinema-key";
    if (fs.existsSync(TEST_DB_FILE)) fs.unlinkSync(TEST_DB_FILE);
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await invalidateYocinemaDownloadRedirect(
      "https://api.yocinema.cc.cd/api/v1/movies/yo_edge_redirect_1/download.mp4?type=translated",
    );
    if (fs.existsSync(TEST_DB_FILE)) fs.unlinkSync(TEST_DB_FILE);
    if (originalDbFile === undefined) delete process.env["MOVIESTREAM_LOCAL_DB_FILE"];
    else process.env["MOVIESTREAM_LOCAL_DB_FILE"] = originalDbFile;
    if (originalYoKey === undefined) delete process.env["YOCINEMA_API_KEY"];
    else process.env["YOCINEMA_API_KEY"] = originalYoKey;
  });

  it("redirects paid playback requests to Cloudflare CDN edge and keeps proxy for free previews or ?proxy=1", () => {
    const cdn = { cdnUrl: "https://cdn.jeliostarrdev.qzz.io/videos/sample.mp4?token=abc" };
    expect(shouldRedirectToCdnEdge({ isFreePreview: false }, cdn, false)).toBe(true);
    expect(shouldRedirectToCdnEdge({}, cdn, false)).toBe(true);
    expect(shouldRedirectToCdnEdge({ isFreePreview: true }, cdn, false)).toBe(false);
    expect(shouldRedirectToCdnEdge({ isFreePreview: false }, cdn, true)).toBe(false);
    expect(shouldRedirectToCdnEdge({ isFreePreview: false }, { cdnUrl: null }, false)).toBe(false);
    expect(
      shouldRedirectToCdnEdge({ isFreePreview: false }, { cdnUrl: "http://insecure.example/a.mp4" }, false),
    ).toBe(false);
  });

  it("validates safe public HTTPS redirect targets and blocks SSRF/private hosts", () => {
    expect(isSafePublicDownloadRedirectUrl("https://cdn.jeliostarrdev.qzz.io/movie.mp4")).toBe(true);
    expect(isSafePublicDownloadRedirectUrl("http://cdn.jeliostarrdev.qzz.io/movie.mp4")).toBe(false);
    expect(isSafePublicDownloadRedirectUrl("https://127.0.0.1/secret.mp4")).toBe(false);
    expect(isSafePublicDownloadRedirectUrl("https://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isSafePublicDownloadRedirectUrl("https://10.0.0.5/internal.mp4")).toBe(false);
    expect(isSafePublicDownloadRedirectUrl("https://localhost:3000/test.mp4")).toBe(false);
  });

  it("forwards HTTP 302 redirect to Cloudflare edge for YOCINEMA downloads without reading the video body", async () => {
    const admin = createTestAdmin();
    const movieId = "00000000-0000-4000-8000-000000008101";
    const userId = "00000000-0000-4000-8000-000000008201";
    const cdnEdgeUrl = "https://cdn.jeliostarrdev.qzz.io/r2/edge-movie.mp4?sig=fresh123";

    await admin.from("subscriptions").insert({
      user_id: userId,
      plan_id: "00000000-0000-4000-8000-000000006001",
      plan_name: "Monthly",
      starts_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    });
    await admin.from("movies").insert({
      id: movieId,
      slug: "edge-redirect-movie",
      title: "Edge Redirect Movie",
      description: "Test",
      release_year: 2026,
      duration_minutes: 100,
      age_rating: "PG-13",
      rating: 8.4,
      poster_url: "/poster.jpg",
      backdrop_url: "/backdrop.jpg",
      yocinema_id: "yo_edge_redirect_1",
      published: true,
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("api.yocinema.cc.cd")) {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 307,
          headers: { location: cdnEdgeUrl },
        });
      }
      throw new Error(`Unexpected body fetch to CDN during 302 redirect: ${url}`);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const req = new Request("https://moviestream.local/api/download?t=dummy", {
      method: "GET",
      headers: { range: "bytes=0-4194303" },
    });

    const res = await serveDownloadRequest(req, admin, userId, { movieId }, {
      overrideFilename: "Edge Redirect Movie.mp4",
      preferredAudioType: "translated",
      preferredEndpoint: "download",
    });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(cdnEdgeUrl);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("x-download-resumable")).toBe("1");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves Range, If-Range, ETag, 206 Partial Content, and returns retryable 503 on network drops in ?proxy=1 mode", async () => {
    const admin = createTestAdmin();
    const movieId = "00000000-0000-4000-8000-000000008102";
    const userId = "00000000-0000-4000-8000-000000008202";
    const cdnEdgeUrl = "https://cdn.jeliostarrdev.qzz.io/r2/resumable-movie.mp4?sig=proxy123";

    await admin.from("subscriptions").insert({
      user_id: userId,
      plan_id: "00000000-0000-4000-8000-000000006001",
      plan_name: "Monthly",
      starts_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    });
    await admin.from("movies").insert({
      id: movieId,
      slug: "resumable-proxy-movie",
      title: "Resumable Proxy Movie",
      description: "Test",
      release_year: 2026,
      duration_minutes: 95,
      age_rating: "PG-13",
      rating: 8.0,
      poster_url: "/poster.jpg",
      backdrop_url: "/backdrop.jpg",
      yocinema_id: "yo_edge_redirect_1",
      published: true,
    });

    // 1) Successful Range resume via ?proxy=1
    let seenRange: string | null = null;
    let seenIfRange: string | null = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("api.yocinema.cc.cd")) {
        return new Response(null, { status: 307, headers: { location: cdnEdgeUrl } });
      }
      const headers = new Headers(init?.headers);
      seenRange = headers.get("range");
      seenIfRange = headers.get("if-range");
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 4194304-4194307/8388608",
          "content-length": "4",
          etag: '"etag-abc-123"',
          "last-modified": "Fri, 04 Dec 2026 12:00:00 GMT",
          "accept-ranges": "bytes",
        },
      });
    }) as unknown as typeof fetch;

    const rangeReq = new Request("https://moviestream.local/api/download?t=dummy&proxy=1", {
      method: "GET",
      headers: {
        range: "bytes=4194304-4194307",
        "if-range": '"etag-abc-123"',
      },
    });

    const res206 = await serveDownloadRequest(rangeReq, admin, userId, { movieId }, {
      overrideFilename: "Resumable Proxy Movie.mp4",
      preferredAudioType: "translated",
      preferredEndpoint: "download",
    });

    expect(res206.status).toBe(206);
    expect(seenRange).toBe("bytes=4194304-4194307");
    expect(seenIfRange).toBe('"etag-abc-123"');
    expect(res206.headers.get("etag")).toBe('"etag-abc-123"');
    expect(res206.headers.get("content-range")).toBe("bytes 4194304-4194307/8388608");
    expect(res206.headers.get("accept-ranges")).toBe("bytes");

    // 2) Upstream transient network drop returns retryable 503 with Retry-After
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("api.yocinema.cc.cd")) {
        return new Response(null, { status: 307, headers: { location: cdnEdgeUrl } });
      }
      throw new TypeError("fetch failed: ECONNRESET");
    }) as unknown as typeof fetch;

    const dropRes = await serveDownloadRequest(rangeReq, admin, userId, { movieId }, {
      overrideFilename: "Resumable Proxy Movie.mp4",
      preferredAudioType: "translated",
      preferredEndpoint: "download",
    });

    expect(dropRes.status).toBe(503);
    expect(dropRes.headers.get("retry-after")).toBe("3");
    const dropBody = (await dropRes.json()) as { retryable?: boolean };
    expect(dropBody.retryable).toBe(true);
  });
});

describe("Resumable Range download manager & network error classification", () => {
  const originalFetch = globalThis.fetch;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await downloadManager.cancel(buildDownloadId({ kind: "movie", movieId: "resumable-test-1" }));
  });

  it("classifies network I/O drops separately as retryable (never permanent failure or cancellation)", () => {
    const netDrop = classifyDownloadError(new TypeError("Failed to fetch"), { isOnline: true });
    expect(netDrop.kind).toBe("network-io");
    expect(netDrop.retryable).toBe(true);

    const offlineDrop = classifyDownloadError(new Error("net::ERR_INTERNET_DISCONNECTED"), {
      isOnline: false,
    });
    expect(offlineDrop.kind).toBe("network-io");
    expect(offlineDrop.retryable).toBe(true);
    if (offlineDrop.kind === "network-io") {
      expect(offlineDrop.offline).toBe(true);
    }

    const server503 = classifyDownloadError(null, { httpStatus: 503, isOnline: true });
    expect(server503.kind).toBe("network-io");
    expect(server503.retryable).toBe(true);

    const expired403 = classifyDownloadError(null, { httpStatus: 403 });
    expect(expired403.kind).toBe("auth-expired");
    expect(expired403.retryable).toBe(true);

    const missing404 = classifyDownloadError(null, { httpStatus: 404 });
    expect(missing404.kind).toBe("permanent-failure");
    expect(missing404.retryable).toBe(false);

    const userCancel = classifyDownloadError(new DOMException("Aborted", "AbortError"), {
      userCancelled: true,
    });
    expect(userCancel.kind).toBe("cancelled");

    const userPause = classifyDownloadError(new DOMException("Aborted", "AbortError"), {
      userPaused: true,
    });
    expect(userPause.kind).toBe("paused");
    expect(userPause.retryable).toBe(true);
  });

  it("keeps paused and waiting-network downloads visible in Active Downloads", () => {
    expect(isVisibleInActiveDownloads("downloading")).toBe(true);
    expect(isVisibleInActiveDownloads("paused")).toBe(true);
    expect(isVisibleInActiveDownloads("waiting-network")).toBe(true);
    expect(isVisibleInActiveDownloads("failed")).toBe(true);
    expect(isVisibleInActiveDownloads("completed")).toBe(true);
    expect(isVisibleInActiveDownloads("cancelled")).toBe(false);

    expect(isRetryableDownloadStatus("paused")).toBe(true);
    expect(isRetryableDownloadStatus("waiting-network")).toBe(true);
    expect(isRetryableDownloadStatus("failed")).toBe(false);
    expect(parseContentRangeTotal("bytes 0-4194303/8388608")).toBe(8388608);
    expect(appendProxyParam("/api/download?t=abc")).toBe("/api/download?t=abc&proxy=1");
  });

  it("pauses on mid-download network drop without marking failed and resumes from the saved Range byte offset", async () => {
    installInMemoryIndexedDb();
    const totalSize = DOWNLOAD_CHUNK_BYTES + 1024; // 4 MB + 1 KB (2 chunks)
    const sentRanges: string[] = [];
    let attempt = 0;

    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      sentRanges.push(range);
      attempt += 1;

      if (attempt === 1) {
        // Chunk 1 succeeds (0 .. DOWNLOAD_CHUNK_BYTES - 1)
        const bytes = new Uint8Array(DOWNLOAD_CHUNK_BYTES);
        bytes.fill(7);
        return new Response(bytes, {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": `bytes 0-${DOWNLOAD_CHUNK_BYTES - 1}/${totalSize}`,
            "content-length": String(DOWNLOAD_CHUNK_BYTES),
            etag: '"movie-v1"',
          },
        });
      }

      if (attempt === 2) {
        // Simulate sudden mobile connection drop on chunk 2!
        throw new TypeError("Failed to fetch");
      }

      // Attempt 3 (after resume): serves remaining 1024 bytes starting at DOWNLOAD_CHUNK_BYTES
      const tail = new Uint8Array(1024);
      tail.fill(9);
      return new Response(tail, {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": `bytes ${DOWNLOAD_CHUNK_BYTES}-${totalSize - 1}/${totalSize}`,
          "content-length": "1024",
          etag: '"movie-v1"',
        },
      });
    }) as unknown as typeof fetch;

    const target = { kind: "movie" as const, movieId: "resumable-test-1" };
    const id = buildDownloadId(target);

    const started = await downloadManager.startOrResume({
      target,
      url: "/api/download?t=signed123",
      filename: "Resumable Test.mp4",
      sizeBytes: totalSize,
    });
    expect(started.mode).toBe("resumable");

    // Wait briefly for chunk 1 to finish and chunk 2 to hit the simulated network drop
    await vi.waitFor(() => {
      const rec = downloadManager.getRecord(id);
      expect(rec?.status).toBe("waiting-network");
    });

    const droppedRecord = downloadManager.getRecord(id)!;
    // CRITICAL: Must NEVER be marked "failed" and MUST preserve exact bytes downloaded!
    expect(droppedRecord.status).not.toBe("failed");
    expect(droppedRecord.downloadedBytes).toBe(DOWNLOAD_CHUNK_BYTES);
    expect(isVisibleInActiveDownloads(droppedRecord.status)).toBe(true);

    // Manually resume (or online event triggers resume) — MUST request bytes=4194304-..., NOT bytes=0-...
    await downloadManager.resume(id);

    await vi.waitFor(() => {
      const rec = downloadManager.getRecord(id);
      expect(rec?.status).toBe("completed");
    });

    expect(sentRanges).toEqual([
      `bytes=0-${DOWNLOAD_CHUNK_BYTES - 1}`,
      `bytes=${DOWNLOAD_CHUNK_BYTES}-${totalSize - 1}`,
      `bytes=${DOWNLOAD_CHUNK_BYTES}-${totalSize - 1}`,
    ]);
    expect(downloadManager.getRecord(id)?.downloadedBytes).toBe(totalSize);
  });

  it("caps Blob fallback assembly on low-memory devices", () => {
    expect(getMaxBlobFallbackBytes(2)).toBe(512 * 1024 * 1024);
    expect(getMaxBlobFallbackBytes(1)).toBe(512 * 1024 * 1024);
    expect(getMaxBlobFallbackBytes(8)).toBe(1536 * 1024 * 1024);
  });
});
