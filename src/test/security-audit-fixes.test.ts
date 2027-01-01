import { describe, expect, it } from "vitest";
import { buildBrandedFfmpegArgs, createBrandedDownloadStream } from "@/lib/branded-download.server";
import { executeLocalRpc } from "@/integrations/supabase/local-store.server";
import { Route as SubtitleRoute } from "@/routes/api/yocinema-axis/subtitle";

describe("Security audit regression & PoC verification", () => {
  it("blocks private/loopback/metadata hosts in branded download stream source URLs", async () => {
    const blocked = [
      "http://127.0.0.1:8080/video.mp4",
      "http://localhost/video.mp4",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/internal.mp4",
      "http://192.168.1.10/private.mp4",
      "http://172.16.0.1/internal.mp4",
      "file:///etc/passwd",
    ];
    for (const url of blocked) {
      const res = await createBrandedDownloadStream({ sourceUrl: url });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("invalid_source_url");
      }
    }
  });

  it("isolates ffmpeg file protocol whitelist strictly to the local logo input", () => {
    const args = buildBrandedFfmpegArgs({
      sourceUrl: "https://stream.yocinema.dpdns.org/sample.mp4",
      logoPath: "/tmp/logo.png",
    });
    const firstWlIdx = args.indexOf("-protocol_whitelist");
    const firstInputIdx = args.indexOf("-i");
    const secondWlIdx = args.indexOf("-protocol_whitelist", firstWlIdx + 1);
    const secondInputIdx = args.indexOf("-i", firstInputIdx + 1);

    expect(firstWlIdx).toBeGreaterThan(-1);
    expect(args[firstWlIdx + 1]).toBe("http,https,tcp,tls,crypto");
    expect(firstWlIdx).toBeLessThan(firstInputIdx);
    expect(secondWlIdx).toBeGreaterThan(firstInputIdx);
    expect(args[secondWlIdx + 1]).toBe("file");
    expect(secondWlIdx).toBeLessThan(secondInputIdx);
  });

  it("denies unauthenticated role lookups in local fallback RPC", () => {
    const res = executeLocalRpc("has_role", {
      _user_id: "00000000-0000-0000-0000-000000000001",
      _role: "admin",
    });
    expect(res).toEqual({ data: false, error: null });
  });

  it("rejects non-allowlisted subtitle proxy URLs cleanly", async () => {
    const handler = SubtitleRoute.options.server?.handlers as {
      GET?: (ctx: { request: Request }) => Promise<Response>;
    };
    const res = await handler.GET!({
      request: new Request(
        "http://127.0.0.1:3000/api/yocinema-axis/subtitle?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F",
      ),
    });
    expect(res.status).toBe(400);
  });
});
