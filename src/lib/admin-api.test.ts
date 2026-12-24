import { describe, expect, it } from "vitest";
import {
  DEVELOPER_API_ENDPOINTS,
  DEVELOPER_ENV_GROUPS,
  DEVELOPER_TESTABLE_ENDPOINTS,
  buildCurlSnippet,
  buildFetchSnippet,
} from "./admin-api.catalog";

describe("Admin Developer API catalog", () => {
  it("exposes strictly relative GET internal paths in the endpoint tester allowlist", () => {
    expect(DEVELOPER_TESTABLE_ENDPOINTS.length).toBeGreaterThan(0);
    for (const ep of DEVELOPER_TESTABLE_ENDPOINTS) {
      expect(ep.method).toBe("GET");
      expect(ep.path.startsWith("/api/")).toBe(true);
      expect(ep.path).not.toContain("://");
      expect(ep.path).not.toContain("..");
    }
  });

  it("builds safe placeholder cURL and fetch snippets without hardcoded secrets", () => {
    const streamEp = DEVELOPER_API_ENDPOINTS.find((e) => e.id === "mobile-stream-resolve");
    expect(streamEp).toBeDefined();

    const curl = buildCurlSnippet("https://moviestream.example/", streamEp!);
    expect(curl).toContain('curl -X POST "https://moviestream.example/api/mobile/stream"');
    expect(curl).toContain("Authorization: Bearer YOUR_ACCESS_TOKEN");
    expect(curl).toContain("X-Device-Id: YOUR_DEVICE_ID");
    expect(curl).toContain('Content-Type: application/json');

    const js = buildFetchSnippet("https://moviestream.example", streamEp!);
    expect(js).toContain('fetch("https://moviestream.example/api/mobile/stream"');
    expect(js).toContain("YOUR_ACCESS_TOKEN");
    expect(js).toContain("YOUR_DEVICE_ID");
  });

  it("lists unique endpoint IDs and keeps env presence keys server-only", () => {
    const ids = DEVELOPER_API_ENDPOINTS.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const group of DEVELOPER_ENV_GROUPS) {
      for (const key of group.keys) {
        expect(key).toMatch(/^[A-Z0-9_]+$/);
        expect(key.startsWith("VITE_")).toBe(false);
      }
    }
  });
});
