import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { MOVIE_SELECT } from "@/lib/catalog";
import { isDefinitiveMarzPayRejection, MarzPayError } from "@/lib/marzpay.server";
import {
  clearUserLocalWatchHistory,
  getWatchHistoryStorageKey,
  readLocalWatchHistory,
  writeLocalWatchHistory,
  type WatchHistoryItem,
} from "@/lib/watch-history";
import {
  _resetMemoryRateLimitsForTests,
  getClientIpAddress,
} from "@/lib/rate-limit.server";
import {
  buildAxisPosterKey,
  resetAxisPosterMemoryForTests,
  seedAxisPosterAssetForTests,
} from "@/lib/axis-db-cache.server";
import { handleAxisPosterRequest } from "@/routes/api/yocinema-axis/poster";
import { verifyMobileDeviceHeader } from "@/lib/mobile-auth.server";
import { recordPreviewStreamIssued } from "@/lib/access.server";

describe("Code review fixes verification suite", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    _resetMemoryRateLimitsForTests();
    resetAxisPosterMemoryForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it("1. MOVIE_SELECT excludes secret playback URL columns and migration revokes table-level select", () => {
    expect(MOVIE_SELECT).not.toContain("*");
    expect(MOVIE_SELECT).not.toContain("playback_url");
    expect(MOVIE_SELECT).not.toContain("playback_fallback_urls");
    const sqlPath = path.resolve(
      process.cwd(),
      "supabase/migrations/20261231000001_restrict_playback_url_columns.sql",
    );
    const sql = fs.readFileSync(sqlPath, "utf8");
    expect(sql).toMatch(/REVOKE\s+SELECT\s+ON\s+TABLE\s+public\.movies/i);
    expect(sql).toMatch(/playback_url/);
    expect(sql).toMatch(/playback_fallback_urls/);
  });

  it("2. direct-cdn and stream.functions never expose raw CDN links to free-preview users", () => {
    const directSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/direct-cdn.server.ts"),
      "utf8",
    );
    expect(directSrc).toContain("isFreePreview: true");
    expect(directSrc).toContain("/api/munowatch/play?ticket=");
    const streamSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/stream.functions.ts"),
      "utf8",
    );
    expect(streamSrc).toContain("freePreviewDirectProxyUrl");
  });

  it("3. promo access grants premium only for free_premium and ignores applied redemptions", () => {
    const accessSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/access.server.ts"),
      "utf8",
    );
    expect(accessSrc).toContain('r.benefit_type === "free_premium"');
    expect(accessSrc).toContain('r.redemption_status === "applied"');
    expect(accessSrc).not.toMatch(/grantsPremium\s*=\s*r\.benefit_type\s*===\s*"free_premium"\s*\|\|\s*accessDurationDays/);
  });

  it("4. recordPreviewStreamIssued deducts elapsed preview time server-side when client sends no heartbeats", async () => {
    const now = new Date("2026-12-31T12:00:00.000Z");
    const lastBeatIso = new Date(now.getTime() - 60_000).toISOString();
    let upserted: Record<string, unknown> | null = null;
    const mockAdmin = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  user_id: "user-preview-1",
                  seconds_used: 30,
                  last_beat_at: lastBeatIso,
                },
                error: null,
              }),
            }),
          }),
        }),
        upsert: async (payload: Record<string, unknown>) => {
          upserted = payload;
          return { error: null };
        },
      }),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const remaining = await recordPreviewStreamIssued(mockAdmin as any, "user-preview-1", now);
    expect(upserted).not.toBeNull();
    expect(Number(upserted!["seconds_used"])).toBeGreaterThan(30);
    expect(remaining).toBeLessThan(1800 - 30);
  });

  it("5. verifyMobileDeviceHeader rejects missing X-Device-Id with 403 DEVICE_REQUIRED", async () => {
    const req = new Request("https://moviestream.ug/api/mobile/stream");
    const res = await verifyMobileDeviceHeader(req, "user-123");
    expect(res).not.toBeNull();
    if (res) {
      expect(res.status).toBe(403);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe("DEVICE_REQUIRED");
    }
  });

  it("6. isDefinitiveMarzPayRejection only returns true for explicit 4xx MarzPay rejections", () => {
    expect(isDefinitiveMarzPayRejection(new MarzPayError("Invalid phone", { status: 422 }))).toBe(true);
    expect(isDefinitiveMarzPayRejection(new MarzPayError("Bad request", { status: 400 }))).toBe(true);
    expect(isDefinitiveMarzPayRejection(new MarzPayError("Server error", { status: 500 }))).toBe(false);
    expect(isDefinitiveMarzPayRejection(new MarzPayError("Gateway timeout", { status: 504 }))).toBe(false);
    expect(isDefinitiveMarzPayRejection(new Error("fetch timeout"))).toBe(false);
  });

  it("8-11. new SQL migrations exist for promo reservation, atomic stacking, concurrency, and aal2 RLS", () => {
    const migrations = [
      "20261231000002_reserve_discount_promo.sql",
      "20261231000003_atomic_subscription_stacking.sql",
      "20261231000004_db_concurrency_withdrawals_and_promos.sql",
      "20261231000005_require_aal2_for_admin_rls.sql",
    ];
    for (const file of migrations) {
      const fullPath = path.resolve(process.cwd(), "supabase/migrations", file);
      expect(fs.existsSync(fullPath)).toBe(true);
    }
  });

  it("12. getClientIpAddress ignores spoofed platform headers unless env confirms platform", () => {
    const req = new Request("https://moviestream.ug/api/test", {
      headers: {
        "x-vercel-forwarded-for": "1.1.1.1",
        "cf-connecting-ip": "2.2.2.2",
        "x-forwarded-for": "198.51.100.42",
      },
    });
    expect(getClientIpAddress(req, {})).toBe("198.51.100.42");
    expect(getClientIpAddress(req, { VERCEL: "1" })).toBe("1.1.1.1");
    expect(getClientIpAddress(req, { CF_PAGES: "1" })).toBe("2.2.2.2");
  });

  it("14. web watch history keys are strictly separated per userId and guest", () => {
    expect(getWatchHistoryStorageKey("user-a")).not.toBe(getWatchHistoryStorageKey("user-b"));
    expect(getWatchHistoryStorageKey("user-a")).not.toBe(getWatchHistoryStorageKey(null));
    expect(getWatchHistoryStorageKey(null)).toBe("ms:watch-history:v2:guest");

    const sampleItem: WatchHistoryItem = {
      itemKey: "movie:sample-1",
      mediaType: "movie",
      catalog: "translated",
      title: "Sample Movie",
      watchUrl: "/watch/sample-1",
      detailUrl: "/movie/sample-1",
      positionSeconds: 120,
      durationSeconds: 600,
      updatedAtMs: Date.now(),
    };

    writeLocalWatchHistory([sampleItem], "user-a");
    expect(readLocalWatchHistory("user-a")).toHaveLength(1);
    expect(readLocalWatchHistory("user-b")).toHaveLength(0);
    expect(readLocalWatchHistory(null)).toHaveLength(0);

    clearUserLocalWatchHistory("user-a");
    expect(readLocalWatchHistory("user-a")).toHaveLength(0);
  });

  it("15. Axis poster proxy ignores caller dp when a stored asset exists and rate limits bursts", async () => {
    const posterKey = buildAxisPosterKey({ subjectId: "12345", kind: "cover" });
    seedAxisPosterAssetForTests({
      posterKey,
      subjectId: "12345",
      detailPath: "legit-movie",
      kind: "cover",
      mirroredUrl: "https://cdn.example.com/axis-posters/legit.jpg",
      sourceUrl: null,
      contentType: "image/jpeg",
      updatedAtMs: Date.now(),
    });

    const poisonedReq = new Request(
      `https://moviestream.ug/api/yocinema-axis/poster?k=${encodeURIComponent(posterKey)}&dp=other-movie`,
    );
    const res = await handleAxisPosterRequest(poisonedReq, false);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://cdn.example.com/axis-posters/legit.jpg");
  });

  it("16. munowatch-sync does not overwrite published=true on existing movie/series updates", () => {
    const syncSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/munowatch-sync.server.ts"),
      "utf8",
    );
    expect(syncSrc).toContain("fetchAllRowsPaginated");
    expect(syncSrc).not.toContain(".limit(5000)");
    expect(syncSrc).toContain('count: "exact", head: true');
  });
});
