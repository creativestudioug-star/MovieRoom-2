import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalSupabaseClient } from "@/integrations/supabase/local-client";
import {
  buildContentDisposition,
  isOpenEndedStartRange,
  parseTotalBytesFromHeaders,
  resolveDownloadSource,
  sanitizeDownloadFilename,
  shouldAttemptBrandedTranscode,
  signDownloadTicket,
  verifyDownloadTicket,
} from "./download.server";

const TEST_DB_FILE = path.join("/tmp", "moviestream-download-test-db.json");

function createTestAdmin() {
  return createLocalSupabaseClient() as unknown as Parameters<typeof resolveDownloadSource>[0];
}

describe("Premium movie download authorization & helpers", () => {
  const originalDbFile = process.env["MOVIESTREAM_LOCAL_DB_FILE"];

  beforeEach(() => {
    process.env["MOVIESTREAM_LOCAL_DB_FILE"] = TEST_DB_FILE;
    if (fs.existsSync(TEST_DB_FILE)) fs.unlinkSync(TEST_DB_FILE);
  });

  afterEach(() => {
    if (fs.existsSync(TEST_DB_FILE)) fs.unlinkSync(TEST_DB_FILE);
    if (originalDbFile === undefined) delete process.env["MOVIESTREAM_LOCAL_DB_FILE"];
    else process.env["MOVIESTREAM_LOCAL_DB_FILE"] = originalDbFile;
  });

  it("signs, verifies, and rejects tampered or expired download tickets", () => {
    const futureExp = Math.floor(Date.now() / 1000) + 900;
    const ticket = signDownloadTicket({
      userId: "00000000-0000-4000-8000-000000009001",
      movieId: "00000000-0000-4000-8000-000000009002",
      filename: "Muzzle.mp4",
      exp: futureExp,
    });

    const verified = verifyDownloadTicket(ticket);
    expect(verified).toEqual({
      userId: "00000000-0000-4000-8000-000000009001",
      movieId: "00000000-0000-4000-8000-000000009002",
      filename: "Muzzle.mp4",
      exp: futureExp,
    });

    // Tampered signature must fail
    const [data, sig] = ticket.split(".");
    const flipped = `${data}.${sig!.slice(0, -1)}${sig!.endsWith("a") ? "b" : "a"}`;
    expect(verifyDownloadTicket(flipped)).toBeNull();

    // Expired ticket must fail
    const expired = signDownloadTicket({
      userId: "00000000-0000-4000-8000-000000009001",
      movieId: "00000000-0000-4000-8000-000000009002",
      filename: "Muzzle.mp4",
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    expect(verifyDownloadTicket(expired)).toBeNull();
  });

  it("derives domain-separated signing keys automatically from YOCINEMA_API_KEY without extra ticket secrets", async () => {
    const originalYoKey = process.env["YOCINEMA_API_KEY"];
    process.env["YOCINEMA_API_KEY"] = "only-yocinema-key-configured";
    try {
      const { signPlaybackTicket } = await import("@/routes/api/yocinema/play");
      const exp = Math.floor(Date.now() / 1000) + 600;
      const dlTicket = signDownloadTicket({
        userId: "00000000-0000-4000-8000-000000009001",
        movieId: "00000000-0000-4000-8000-000000009002",
        filename: "Muzzle.mp4",
        exp,
      });
      const playTicket = signPlaybackTicket({
        yocinemaId: "yo_123",
        userId: "00000000-0000-4000-8000-000000009001",
        exp,
      });
      expect(verifyDownloadTicket(dlTicket)?.filename).toBe("Muzzle.mp4");
      // Playback ticket signature cannot verify as a download ticket (domain separation)
      expect(verifyDownloadTicket(playTicket)).toBeNull();
    } finally {
      if (originalYoKey === undefined) delete process.env["YOCINEMA_API_KEY"];
      else process.env["YOCINEMA_API_KEY"] = originalYoKey;
    }
  });

  it("sanitizes filenames and parses total bytes from HTTP headers", () => {
    expect(sanitizeDownloadFilename('Tom Clancy: "Jack Ryan" / Part 1')).toBe(
      "Tom Clancy Jack Ryan Part 1.mp4",
    );
    expect(sanitizeDownloadFilename("Muzzle.mp4")).toBe("Muzzle.mp4");
    expect(sanitizeDownloadFilename("   ", "fallback")).toBe("fallback.mp4");
    expect(buildContentDisposition("Muzzle.mp4")).toContain('attachment; filename="Muzzle.mp4"');

    const rangeHeaders = new Headers({ "content-range": "bytes 0-0/950650321", "content-length": "1" });
    expect(parseTotalBytesFromHeaders(rangeHeaders)).toBe(950650321);

    const lenHeaders = new Headers({ "content-length": "524288000" });
    expect(parseTotalBytesFromHeaders(lenHeaders)).toBe(524288000);
  });

  it("blocks free, expired, and unconfirmed-payment users from downloading on the server", async () => {
    const admin = createTestAdmin();
    const movieId = "00000000-0000-4000-8000-000000003001";
    const freeUser = "00000000-0000-4000-8000-000000004001";
    const expiredUser = "00000000-0000-4000-8000-000000004002";
    const pendingUser = "00000000-0000-4000-8000-000000004003";
    const paymentId = "00000000-0000-4000-8000-000000005003";

    await admin.from("movies").insert({
      id: movieId,
      slug: "licensed-film",
      title: "Licensed Film",
      description: "Test",
      release_year: 2026,
      duration_minutes: 90,
      age_rating: "PG-13",
      rating: 8.1,
      poster_url: "/poster.jpg",
      backdrop_url: "/backdrop.jpg",
      published: true,
    });
    await admin.from("media_sources").insert({
      movie_id: movieId,
      video_url: "https://cdn.example.com/licensed-film.mp4",
    });

    // Free user
    const rFree = await resolveDownloadSource(admin, freeUser, { movieId }, { probeUpstream: false });
    expect(rFree).toEqual({ ok: false, reason: "premium-required" });

    // Expired subscription
    await admin.from("subscriptions").insert({
      user_id: expiredUser,
      plan_id: "00000000-0000-4000-8000-000000006001",
      plan_name: "Monthly",
      starts_at: new Date(Date.now() - 40 * 86400_000).toISOString(),
      expires_at: new Date(Date.now() - 10 * 86400_000).toISOString(),
    });
    const rExpired = await resolveDownloadSource(admin, expiredUser, { movieId }, { probeUpstream: false });
    expect(rExpired).toEqual({ ok: false, reason: "premium-required" });

    // Unconfirmed payment
    await admin.from("payments").insert({
      id: paymentId,
      user_id: pendingUser,
      plan_id: "00000000-0000-4000-8000-000000006001",
      amount_ugx: 12000,
      phone: "+256770000001",
      reference: "ref-pending-dl",
      status: "pending",
    });
    await admin.from("subscriptions").insert({
      user_id: pendingUser,
      plan_id: "00000000-0000-4000-8000-000000006001",
      plan_name: "Monthly",
      payment_id: paymentId,
      starts_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    });
    const rPending = await resolveDownloadSource(admin, pendingUser, { movieId }, { probeUpstream: false });
    expect(rPending).toEqual({ ok: false, reason: "premium-required" });
  });

  it("allows active and cancelled-before-expiry premium users to download MP4s and rejects HLS playlists", async () => {
    const admin = createTestAdmin();
    const mp4MovieId = "00000000-0000-4000-8000-000000003010";
    const hlsMovieId = "00000000-0000-4000-8000-000000003011";
    const activeUser = "00000000-0000-4000-8000-000000004010";
    const cancelledUser = "00000000-0000-4000-8000-000000004011";
    const paidId = "00000000-0000-4000-8000-000000005010";

    await admin.from("movies").insert([
      {
        id: mp4MovieId,
        slug: "big-buck-bunny",
        title: "Big Buck Bunny",
        description: "Open movie",
        release_year: 2008,
        duration_minutes: 10,
        age_rating: "G",
        rating: 8.5,
        poster_url: "/poster.jpg",
        backdrop_url: "/backdrop.jpg",
        published: true,
      },
      {
        id: hlsMovieId,
        slug: "hls-only-title",
        title: "HLS Only Title",
        description: "HLS stream",
        release_year: 2025,
        duration_minutes: 95,
        age_rating: "PG",
        rating: 7.4,
        poster_url: "/poster.jpg",
        backdrop_url: "/backdrop.jpg",
        published: true,
      },
    ]);
    await admin.from("media_sources").insert([
      { movie_id: mp4MovieId, video_url: "https://cdn.example.com/big-buck-bunny.mp4" },
      { movie_id: hlsMovieId, video_url: "https://cdn.example.com/stream/playlist.m3u8" },
    ]);

    await admin.from("payments").insert({
      id: paidId,
      user_id: activeUser,
      plan_id: "00000000-0000-4000-8000-000000006001",
      amount_ugx: 12000,
      phone: "+256770000002",
      reference: "ref-paid-dl",
      status: "successful",
    });
    await admin.from("subscriptions").insert([
      {
        user_id: activeUser,
        plan_id: "00000000-0000-4000-8000-000000006001",
        plan_name: "Monthly",
        payment_id: paidId,
        starts_at: new Date(Date.now() - 60_000).toISOString(),
        expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
      },
      {
        user_id: cancelledUser,
        plan_id: "00000000-0000-4000-8000-000000006001",
        plan_name: "Monthly",
        starts_at: new Date(Date.now() - 10 * 86400_000).toISOString(),
        expires_at: new Date(Date.now() + 20 * 86400_000).toISOString(),
        cancelled_at: new Date(Date.now() - 86400_000).toISOString(),
      },
    ]);

    const rActive = await resolveDownloadSource(admin, activeUser, { movieId: mp4MovieId }, { probeUpstream: false });
    expect(rActive.ok).toBe(true);
    if (rActive.ok) {
      expect(rActive.filename).toBe("Big Buck Bunny.mp4");
      expect(rActive.provider).toBe("direct");
      expect(rActive.upstreamUrl).toBe("https://cdn.example.com/big-buck-bunny.mp4");
    }

    const rCancelled = await resolveDownloadSource(admin, cancelledUser, { movieId: mp4MovieId }, { probeUpstream: false });
    expect(rCancelled.ok).toBe(true);

    const rHls = await resolveDownloadSource(admin, activeUser, { movieId: hlsMovieId }, { probeUpstream: false });
    expect(rHls).toEqual({ ok: false, reason: "not-available" });
  });

  it("resolves YOCINEMA movie and episode full download.mp4?type=translated endpoints", async () => {
    const originalYoKey = process.env["YOCINEMA_API_KEY"];
    process.env["YOCINEMA_API_KEY"] = "test-yocinema-key";
    try {
      const admin = createTestAdmin();
      const movieId = "00000000-0000-4000-8000-000000003020";
      const seriesId = "00000000-0000-4000-8000-000000003021";
      const episodeId = "00000000-0000-4000-8000-000000003022";
      const premiumUser = "00000000-0000-4000-8000-000000004020";

      await admin.from("subscriptions").insert({
        user_id: premiumUser,
        plan_id: "00000000-0000-4000-8000-000000006001",
        plan_name: "Monthly",
        starts_at: new Date(Date.now() - 60_000).toISOString(),
        expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
      });

      await admin.from("movies").insert({
        id: movieId,
        slug: "sample-translated-movie",
        title: "Sample Translated Movie",
        description: "Test",
        release_year: 2026,
        duration_minutes: 110,
        age_rating: "PG-13",
        rating: 8.2,
        poster_url: "/poster.jpg",
        backdrop_url: "/backdrop.jpg",
        yocinema_id: "6a566379f50f0466c3c4d3fa",
        published: true,
      });

      await admin.from("series").insert({
        id: seriesId,
        slug: "fate-chooses-you",
        title: "Fate Chooses You",
        description: "Test series",
        release_year: 2026,
        age_rating: "TV-14",
        rating: 8.4,
        genre: "Drama",
        poster_url: "/poster.jpg",
        backdrop_url: "/backdrop.jpg",
        yocinema_id: "6a58d84ce66fcca7b9a97eb7",
        published: true,
      });

      await admin.from("episodes").insert({
        id: episodeId,
        series_id: seriesId,
        season_number: 1,
        episode_number: 1,
        title: "Pilot",
        description: "Ep 1",
        duration_minutes: 45,
      });

      const rMovie = await resolveDownloadSource(admin, premiumUser, { movieId }, { probeUpstream: false });
      expect(rMovie.ok).toBe(true);
      if (rMovie.ok) {
        expect(rMovie.provider).toBe("yocinema");
        expect(rMovie.requiresYocinemaKey).toBe(true);
        expect(rMovie.filename).toBe("Sample Translated Movie.mp4");
        expect(rMovie.upstreamUrl).toBe(
          "https://api.yocinema.cc.cd/api/v1/movies/6a566379f50f0466c3c4d3fa/download.mp4?type=translated",
        );
      }

      const rEpisode = await resolveDownloadSource(admin, premiumUser, { episodeId }, { probeUpstream: false });
      expect(rEpisode.ok).toBe(true);
      if (rEpisode.ok) {
        expect(rEpisode.provider).toBe("yocinema");
        expect(rEpisode.requiresYocinemaKey).toBe(true);
        expect(rEpisode.filename).toBe("Fate Chooses You S01E01.mp4");
        expect(rEpisode.upstreamUrl).toBe(
          "https://api.yocinema.cc.cd/api/v1/movies/6a58d84ce66fcca7b9a97eb7/episodes/1/1/download.mp4?type=translated",
        );
      }
    } finally {
      if (originalYoKey === undefined) delete process.env["YOCINEMA_API_KEY"];
      else process.env["YOCINEMA_API_KEY"] = originalYoKey;
    }
  });

  it("prioritizes Bunny Stream ahead of YoCinema when a title has both sources configured", async () => {
    const originalYoKey = process.env["YOCINEMA_API_KEY"];
    const originalBunnyCdn = process.env["BUNNY_STREAM_CDN_HOSTNAME"];
    const originalBunnyLib = process.env["BUNNY_STREAM_LIBRARY_ID"];
    process.env["YOCINEMA_API_KEY"] = "test-yocinema-key";
    process.env["BUNNY_STREAM_CDN_HOSTNAME"] = "vz-12345.b-cdn.net";
    process.env["BUNNY_STREAM_LIBRARY_ID"] = "312456";
    try {
      const admin = createTestAdmin();
      const movieId = "00000000-0000-4000-8000-000000003099";
      const premiumUser = "00000000-0000-4000-8000-000000004099";
      const bunnyGuid = "8c7e1a2b-4f9d-4c11-9a22-1234567890ab";

      await admin.from("subscriptions").insert({
        user_id: premiumUser,
        plan_id: "00000000-0000-4000-8000-000000006001",
        plan_name: "Monthly",
        starts_at: new Date(Date.now() - 60_000).toISOString(),
        expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
      });

      await admin.from("movies").insert({
        id: movieId,
        slug: "bunny-first-film",
        title: "Bunny First Film",
        description: "Test",
        release_year: 2026,
        duration_minutes: 95,
        age_rating: "PG-13",
        rating: 8.5,
        poster_url: "/poster.jpg",
        backdrop_url: "/backdrop.jpg",
        yocinema_id: "yo_legacy_id_999",
        published: true,
      });

      await admin.from("media_sources").insert({
        movie_id: movieId,
        bunny_video_id: bunnyGuid,
        yocinema_movie_id: "yo_legacy_id_999",
        video_url: `https://player.mediadelivery.net/embed/312456/${bunnyGuid}`,
      });

      const resolved = await resolveDownloadSource(admin, premiumUser, { movieId }, { probeUpstream: false });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.provider).toBe("bunny");
        expect(resolved.requiresYocinemaKey).toBe(false);
        expect(resolved.upstreamUrl).toBe(`https://vz-12345.b-cdn.net/${bunnyGuid}/play_720p.mp4`);
      }
    } finally {
      if (originalYoKey === undefined) delete process.env["YOCINEMA_API_KEY"];
      else process.env["YOCINEMA_API_KEY"] = originalYoKey;
      if (originalBunnyCdn === undefined) delete process.env["BUNNY_STREAM_CDN_HOSTNAME"];
      else process.env["BUNNY_STREAM_CDN_HOSTNAME"] = originalBunnyCdn;
      if (originalBunnyLib === undefined) delete process.env["BUNNY_STREAM_LIBRARY_ID"];
      else process.env["BUNNY_STREAM_LIBRARY_ID"] = originalBunnyLib;
    }
  });

  it("streams with Content-Disposition: attachment when ?attachment=1 is passed so browsers save directly to device files", async () => {
    const { serveDownloadRequest } = await import("./download.server");
    const admin = createTestAdmin();
    const movieId = "00000000-0000-4000-8000-000000003150";
    const premiumUser = "00000000-0000-4000-8000-000000004150";

    await admin.from("subscriptions").insert({
      user_id: premiumUser,
      plan_id: "00000000-0000-4000-8000-000000006001",
      plan_name: "Monthly",
      starts_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    });
    await admin.from("movies").insert({
      id: movieId,
      slug: "device-file-film",
      title: "Device File Film",
      description: "Test",
      release_year: 2026,
      duration_minutes: 100,
      age_rating: "PG-13",
      rating: 8.3,
      poster_url: "/poster.jpg",
      backdrop_url: "/backdrop.jpg",
      published: true,
    });
    await admin.from("media_sources").insert({
      movie_id: movieId,
      video_url: "https://cdn.example.com/device-file-film.mp4",
    });

    const originalFetch = globalThis.fetch;
    let capturedGetAcceptEncoding: string | null = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "4" },
        });
      }
      capturedGetAcceptEncoding = headers.get("accept-encoding");
      return new Response(new Uint8Array([0, 1, 2, 3]), {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": "4",
          "accept-ranges": "bytes",
        },
      });
    }) as typeof fetch;

    try {
      const req = new Request("https://moviestream.local/api/download?ticket=ok&attachment=1", {
        method: "GET",
      });
      const res = await serveDownloadRequest(req, admin, premiumUser, { movieId }, {
        overrideFilename: "Device File Film.mp4",
      });
      expect(res.status).toBe(200);
      expect(capturedGetAcceptEncoding).toBe("identity");
      expect(res.headers.get("content-disposition")).toContain(
        'attachment; filename="Device File Film.mp4"',
      );
      expect(res.headers.get("content-type")).toBe("video/mp4");
      expect(res.headers.get("content-length")).toBe("4");
      expect(res.headers.get("x-accel-buffering")).toBe("no");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-moviestream-branded")).toBe("0");
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(Array.from(bytes)).toEqual([0, 1, 2, 3]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects HLS playlist responses and dead 404/HTML upstream URLs instead of serving broken MP4s", async () => {
    const admin = createTestAdmin();
    const hlsContentMovieId = "00000000-0000-4000-8000-000000003160";
    const deadMovieId = "00000000-0000-4000-8000-000000003161";
    const premiumUser = "00000000-0000-4000-8000-000000004160";

    await admin.from("subscriptions").insert({
      user_id: premiumUser,
      plan_id: "00000000-0000-4000-8000-000000006001",
      plan_name: "Monthly",
      starts_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    });
    await admin.from("movies").insert([
      {
        id: hlsContentMovieId,
        slug: "unmatched-hls-mime-xyz99",
        title: "Unmatched HLS Mime XYZ99",
        description: "Test",
        release_year: 2026,
        duration_minutes: 90,
        age_rating: "PG-13",
        rating: 8.0,
        poster_url: "/poster.jpg",
        backdrop_url: "/backdrop.jpg",
        published: true,
      },
      {
        id: deadMovieId,
        slug: "unmatched-dead-link-xyz99",
        title: "Unmatched Dead Link XYZ99",
        description: "Test",
        release_year: 2026,
        duration_minutes: 90,
        age_rating: "PG-13",
        rating: 8.0,
        poster_url: "/poster.jpg",
        backdrop_url: "/backdrop.jpg",
        published: true,
      },
    ]);
    await admin.from("media_sources").insert([
      { movie_id: hlsContentMovieId, video_url: "https://cdn.example.com/disguised-stream" },
      { movie_id: deadMovieId, video_url: "https://cdn.example.com/removed-movie.mp4" },
    ]);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("disguised-stream")) {
        return new Response("#EXTM3U", {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        });
      }
      return new Response("<html>404 Not Found</html>", {
        status: 404,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;

    try {
      const hlsRes = await resolveDownloadSource(
        admin,
        premiumUser,
        { movieId: hlsContentMovieId },
        { probeUpstream: true },
      );
      expect(hlsRes.ok).toBe(false);

      const deadRes = await resolveDownloadSource(
        admin,
        premiumUser,
        { movieId: deadMovieId },
        { probeUpstream: true },
      );
      expect(deadRes).toMatchObject({ ok: false, reason: "source-unavailable" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("allows branded transcoding for open-ended Range: bytes=0- while excluding mid-file/chunked ranges, HEAD, and raw=1", () => {
    expect(isOpenEndedStartRange(null)).toBe(true);
    expect(isOpenEndedStartRange("bytes=0-")).toBe(true);
    expect(isOpenEndedStartRange("  BYTES=0-  ")).toBe(true);
    expect(isOpenEndedStartRange("bytes=0-4194303")).toBe(false);
    expect(isOpenEndedStartRange("bytes=1024-")).toBe(false);

    const origVitest = process.env["VITEST"];
    const origVercel = process.env["VERCEL"];
    const origDisable = process.env["DISABLE_BRANDED_DOWNLOADS"];
    delete process.env["VITEST"];
    delete process.env["VERCEL"];
    delete process.env["DISABLE_BRANDED_DOWNLOADS"];
    try {
      const normalUrl = new URL("https://moviestream.local/api/download?ticket=ok&attachment=1");
      const rawUrl = new URL("https://moviestream.local/api/download?ticket=ok&raw=1");
      expect(shouldAttemptBrandedTranscode(normalUrl, "GET", null)).toBe(true);
      expect(shouldAttemptBrandedTranscode(normalUrl, "GET", "bytes=0-")).toBe(true);
      expect(shouldAttemptBrandedTranscode(normalUrl, "GET", "bytes=0-4194303")).toBe(false);
      expect(shouldAttemptBrandedTranscode(normalUrl, "GET", "bytes=5000-")).toBe(false);
      expect(shouldAttemptBrandedTranscode(normalUrl, "HEAD", null)).toBe(false);
      expect(shouldAttemptBrandedTranscode(rawUrl, "GET", null)).toBe(false);
    } finally {
      if (origVitest === undefined) delete process.env["VITEST"];
      else process.env["VITEST"] = origVitest;
      if (origVercel === undefined) delete process.env["VERCEL"];
      else process.env["VERCEL"] = origVercel;
      if (origDisable === undefined) delete process.env["DISABLE_BRANDED_DOWNLOADS"];
      else process.env["DISABLE_BRANDED_DOWNLOADS"] = origDisable;
    }
  });
});
