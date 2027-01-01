import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { signDownloadTicket, verifyDownloadTicket } from "./download.server";
import {
  applySecurityHeaders,
  buildStrictCorsHeaders,
  enforceAllowedHttpMethods,
  verifyCsrfOrigin,
  withRequestTimeout,
} from "./http-security.server";
import { verifyMarzPayWebhookSignature } from "./marzpay.server";
import { signMunowatchTicket, verifyMunowatchTicket } from "./munowatch.server";
import {
  _resetMemoryRateLimitsForTests,
  buildRateLimitedResponse,
  checkRateLimit,
  resetRateLimit,
} from "./rate-limit.server";
import {
  buildStructuredSecurityEvent,
  maskIdentifierForLog,
  maskIpForLog,
  redactLogValue,
} from "./security-log.server";
import {
  DEFAULT_MAX_JSON_BYTES,
  MobileAccountBodySchema,
  MobileAuthBodySchema,
  MobileCatalogQuerySchema,
  MobilePaymentsBodySchema,
  escapeHtml,
  parseStrictJsonBody,
  parseStrictQueryParams,
  sanitizePlainDisplayText,
  sanitizeSearchQuery,
} from "./validation.server";
import { signPlaybackTicket, verifyPlaybackTicket } from "@/routes/api/yocinema/play";

const CLIENT_FORBIDDEN_PATTERNS = [
  /SUPABASE_SERVICE_ROLE_KEY/,
  /MARZPAY_API_SECRET/,
  /MARZPAY_WEBHOOK_SECRET/,
  /YOCINEMA_API_KEY/,
  /BUNNY_STREAM_API_KEY/,
  /BUNNY_STREAM_TOKEN_AUTH_KEY/,
  /R2_SECRET_ACCESS_KEY/,
  /UPSTASH_REDIS_REST_TOKEN/,
  /CRON_SECRET/,
  /sb_secret_[a-zA-Z0-9_-]+/,
];

function collectFiles(dir: string, exts: string[]): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "build" || entry.name === "dist") continue;
      results.push(...collectFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

describe("Phase 4 Security Scan — Client Secret Exposure", () => {
  it("verifies zero server secrets or secret env names exist in frontend components, hooks, or Android client code", () => {
    const root = process.cwd();
    const clientDirs = [
      path.join(root, "src/components"),
      path.join(root, "src/hooks"),
      path.join(root, "android/app/src"),
    ];
    const files = clientDirs.flatMap((d) => collectFiles(d, [".ts", ".tsx", ".js", ".kt", ".java", ".xml"]));
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const pattern of CLIENT_FORBIDDEN_PATTERNS) {
        if (pattern.test(text)) {
          violations.push(`${path.relative(root, file)} matched ${pattern}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("Phase 2 — Strict Input Validation, SQLi & XSS Sanitization", () => {
  it("rejects unexpected fields (mass assignment / privilege escalation payloads) via .strict()", async () => {
    const req = new Request("https://moviestream.test/api/mobile/auth", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "signup",
        email: "user@example.com",
        password: "Password123!",
        role: "admin",
        is_admin: true,
      }),
    });
    const res = await parseStrictJsonBody(req, MobileAuthBodySchema);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.response.status).toBe(400);
      const body = (await res.response.json()) as { error?: string };
      expect(body.error).toMatch(/Unexpected field/i);
    }
  });

  it("rejects malformed JSON and oversized request bodies (> 32 KB -> HTTP 413)", async () => {
    const malformedReq = new Request("https://moviestream.test/api/mobile/auth", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    });
    const malformed = await parseStrictJsonBody(malformedReq, MobileAuthBodySchema);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.response.status).toBe(400);

    const hugePayload = JSON.stringify({
      action: "login",
      email: "a@b.com",
      password: "x".repeat(DEFAULT_MAX_JSON_BYTES + 2048),
    });
    const oversizedReq = new Request("https://moviestream.test/api/mobile/auth", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: hugePayload,
    });
    const oversized = await parseStrictJsonBody(oversizedReq, MobileAuthBodySchema);
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.response.status).toBe(413);
  });

  it("rejects SQLi/invalid UUIDs and sanitizes XSS payloads in display names & search", async () => {
    const sqliReq = new Request("https://moviestream.test/api/mobile/payments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "status",
        paymentId: "' OR 1=1 --",
      }),
    });
    const sqliRes = await parseStrictJsonBody(sqliReq, MobilePaymentsBodySchema);
    expect(sqliRes.ok).toBe(false);
    if (!sqliRes.ok) expect(sqliRes.response.status).toBe(400);

    const xssReq = new Request("https://moviestream.test/api/mobile/account", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "update-profile",
        fullName: '<script>alert("xss")</script> Jane\u0000 Doe',
      }),
    });
    const xssRes = await parseStrictJsonBody(xssReq, MobileAccountBodySchema);
    expect(xssRes.ok).toBe(true);
    if (xssRes.ok && xssRes.data.action === "update-profile") {
      expect(xssRes.data.fullName).not.toContain("<");
      expect(xssRes.data.fullName).not.toContain(">");
      expect(xssRes.data.fullName).not.toContain("\u0000");
    }

    expect(sanitizePlainDisplayText("<img src=x onerror=alert(1)>Bob")).not.toMatch(/[<>]/);
    expect(escapeHtml(`<script>"'&</script>`)).toBe("&lt;script&gt;&quot;&#39;&amp;&lt;/script&gt;");
    expect(sanitizeSearchQuery("  action\u0000\u0007   movies  ").length).toBeLessThanOrEqual(120);
  });

  it("rejects unexpected or SQLi query params on catalog endpoint", () => {
    const badSlugReq = new Request(
      "https://moviestream.test/api/mobile/catalog?type=movie&slug=abc%27%20UNION%20SELECT%20*",
    );
    const badSlug = parseStrictQueryParams(badSlugReq, MobileCatalogQuerySchema);
    expect(badSlug.ok).toBe(false);

    const extraParamReq = new Request("https://moviestream.test/api/mobile/catalog?type=home&admin=true");
    const extraParam = parseStrictQueryParams(extraParamReq, MobileCatalogQuerySchema);
    expect(extraParam.ok).toBe(false);

    const validReq = new Request("https://moviestream.test/api/mobile/catalog?type=movies&page=2&limit=24&sort=newest");
    const valid = parseStrictQueryParams(validReq, MobileCatalogQuerySchema);
    expect(valid.ok).toBe(true);
  });
});

describe("Phase 2 — API & Transport Hardening (CORS, CSRF, Methods, Headers, Timeouts)", () => {
  it("enforces strict CORS origins without wildcarding API routes", () => {
    const trustedReq = new Request("https://moviestream.test/api/mobile/catalog", {
      headers: { Origin: "https://moviestream.test" },
    });
    const trustedHeaders = buildStrictCorsHeaders(trustedReq, ["GET", "OPTIONS"], {
      PUBLIC_SITE_URL: "https://moviestream.test",
    });
    expect(trustedHeaders["Access-Control-Allow-Origin"]).toBe("https://moviestream.test");

    const evilReq = new Request("https://moviestream.test/api/mobile/auth", {
      headers: { Origin: "https://evil-attacker.example" },
    });
    const evilHeaders = buildStrictCorsHeaders(evilReq, ["POST", "OPTIONS"], {
      PUBLIC_SITE_URL: "https://moviestream.test",
    });
    expect(evilHeaders["Access-Control-Allow-Origin"]).toBeUndefined();
  });

  it("blocks cross-site cookie-authenticated CSRF mutations while permitting same-origin & bearer APIs", () => {
    const crossSiteCookieReq = new Request("https://moviestream.test/_serverFn/updateProfile", {
      method: "POST",
      headers: {
        Cookie: "sb-access-token=session123",
        Origin: "https://evil.example",
      },
    });
    expect(verifyCsrfOrigin(crossSiteCookieReq, { PUBLIC_SITE_URL: "https://moviestream.test" }).ok).toBe(false);

    const sameOriginReq = new Request("https://moviestream.test/_serverFn/updateProfile", {
      method: "POST",
      headers: {
        Cookie: "sb-access-token=session123",
        Origin: "https://moviestream.test",
      },
    });
    expect(verifyCsrfOrigin(sameOriginReq, { PUBLIC_SITE_URL: "https://moviestream.test" }).ok).toBe(true);

    const bearerMobileReq = new Request("https://moviestream.test/api/mobile/account", {
      method: "POST",
      headers: {
        Authorization: "Bearer mobile-jwt",
      },
    });
    expect(verifyCsrfOrigin(bearerMobileReq).ok).toBe(true);

    // Reverse-proxied preview host (e.g., Cloud Run / nginx forwarding Host: localhost:3000)
    // must allow same-origin POST requests matching X-Forwarded-Host even when PUBLIC_SITE_URL points to prod
    const proxiedSameOriginReq = new Request("http://localhost:3000/_serverFn/getYocinemaDashboard", {
      method: "POST",
      headers: {
        Host: "localhost:3000",
        "X-Forwarded-Host": "preview-app.europe-west2.run.app",
        "X-Forwarded-Proto": "https",
        Origin: "https://preview-app.europe-west2.run.app",
        "Sec-Fetch-Site": "same-origin",
        Cookie: "__SECURE-proxy_auth=1",
      },
    });
    expect(
      verifyCsrfOrigin(proxiedSameOriginReq, { PUBLIC_SITE_URL: "https://moviestream.test" }).ok,
    ).toBe(true);

    const proxiedCrossSiteReq = new Request("http://localhost:3000/_serverFn/getYocinemaDashboard", {
      method: "POST",
      headers: {
        Host: "localhost:3000",
        "X-Forwarded-Host": "preview-app.europe-west2.run.app",
        "X-Forwarded-Proto": "https",
        Origin: "https://evil.example",
        Cookie: "__SECURE-proxy_auth=1",
      },
    });
    expect(
      verifyCsrfOrigin(proxiedCrossSiteReq, { PUBLIC_SITE_URL: "https://moviestream.test" }).ok,
    ).toBe(false);
  });

  it("restricts disallowed HTTP methods with HTTP 405 and Allow header", () => {
    const req = new Request("https://moviestream.test/api/mobile/auth", { method: "DELETE" });
    const denied = enforceAllowedHttpMethods(req);
    expect(denied).not.toBeNull();
    expect(denied?.status).toBe(405);
    expect(denied?.headers.get("Allow")).toBe("POST, OPTIONS");

    const okReq = new Request("https://moviestream.test/api/mobile/auth", { method: "POST" });
    expect(enforceAllowedHttpMethods(okReq)).toBeNull();
  });

  it("applies CSP, HSTS, X-Content-Type-Options, and X-Frame-Options security headers", () => {
    const headers = new Headers();
    const req = new Request("https://moviestream.test/api/mobile/auth", { method: "POST" });
    applySecurityHeaders(headers, req, "/api/mobile/auth");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("X-Frame-Options")).toBe("DENY");
    expect(headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(headers.get("Strict-Transport-Security")).toContain("max-age=31536000");

    const htmlHeaders = new Headers();
    const htmlReq = new Request("https://moviestream.test/", { method: "GET" });
    applySecurityHeaders(htmlHeaders, htmlReq, "/");
    expect(htmlHeaders.get("X-Frame-Options")).toBe("SAMEORIGIN");
    const htmlCsp = htmlHeaders.get("Content-Security-Policy") ?? "";
    expect(htmlCsp).toBe("base-uri 'self'; object-src 'none'");
    expect(htmlCsp).not.toContain("frame-src");
    expect(htmlCsp).not.toContain("default-src");
    expect(htmlHeaders.get("Cross-Origin-Embedder-Policy")).toBeNull();
  });

  it("returns HTTP 504 on request timeout without hanging", async () => {
    const req = new Request("https://moviestream.test/api/mobile/catalog");
    const res = await withRequestTimeout(
      () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("late")), 200)),
      25,
      req,
    );
    expect(res.status).toBe(504);
  });
});

describe("Phase 2 — Non-Blocking Rate Limiting & Brute-Force Lockout (HTTP 429)", () => {
  beforeEach(() => {
    _resetMemoryRateLimitsForTests();
  });

  it("triggers HTTP 429 with Retry-After after exceeding auth login attempts, and returns immediately (no sleep)", async () => {
    const start = Date.now();
    for (let i = 0; i < 5; i++) {
      const r = await checkRateLimit("auth_login_account", "198.51.100.10:victim@example.com");
      expect(r.allowed).toBe(true);
    }
    const blocked = await checkRateLimit("auth_login_account", "198.51.100.10:victim@example.com");
    const elapsedMs = Date.now() - start;

    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(200);

    const res = buildRateLimitedResponse(blocked);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);

    // Clearing after successful login restores access
    await resetRateLimit("auth_login_account", "198.51.100.10:victim@example.com");
    const afterReset = await checkRateLimit("auth_login_account", "198.51.100.10:victim@example.com");
    expect(afterReset.allowed).toBe(true);
  });
});

describe("Phase 3 — Video Ticket Signing & Unauthorized Playback Rejection", () => {
  it("accepts valid short-lived tickets and rejects forged, tampered, or expired playback & download tickets", () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const validMuno = signMunowatchTicket({
      kind: "movie",
      munowatchId: "4760",
      userId: "user-123",
      isFreePreview: false,
      exp: nowSec + 1800,
    });
    expect(verifyMunowatchTicket(validMuno)?.userId).toBe("user-123");
    expect(verifyMunowatchTicket(`${validMuno}tampered`)).toBeNull();

    const expiredMuno = signMunowatchTicket({
      kind: "movie",
      munowatchId: "4760",
      userId: "user-123",
      isFreePreview: false,
      exp: nowSec - 10,
    });
    expect(verifyMunowatchTicket(expiredMuno)).toBeNull();

    const validYo = signPlaybackTicket({
      yocinemaId: "movie-99",
      userId: "user-123",
      isFreePreview: false,
      exp: nowSec + 1800,
    });
    expect(verifyPlaybackTicket(validYo)?.yocinemaId).toBe("movie-99");
    expect(verifyPlaybackTicket("forged.signature")).toBeNull();

    const validDl = signDownloadTicket({
      userId: "user-123",
      movieId: "11111111-1111-4111-8111-111111111111",
      filename: "Movie.mp4",
      exp: nowSec + 1800,
    });
    expect(verifyDownloadTicket(validDl)?.userId).toBe("user-123");
    expect(verifyDownloadTicket(`${validDl.slice(0, -4)}AAAA`)).toBeNull();
  });
});

describe("Phase 3 — Payment Webhook Signature, Replay & Settlement Validation", () => {
  it("verifies HMAC-SHA256 webhook signatures and rejects tampered signatures or stale timestamps", () => {
    const secret = "test-marzpay-webhook-secret-999";
    const rawBody = JSON.stringify({
      event_id: "evt_12345",
      transaction: { reference: "ref-001", status: "completed", amount: 5000, currency: "UGX" },
    });
    const validSig = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

    const okHeaders = new Headers({ "x-marzpay-signature": `sha256=${validSig}` });
    expect(verifyMarzPayWebhookSignature(rawBody, okHeaders, { MARZPAY_WEBHOOK_SECRET: secret }).ok).toBe(true);

    const badHeaders = new Headers({ "x-marzpay-signature": "sha256=deadbeefdeadbeef" });
    expect(verifyMarzPayWebhookSignature(rawBody, badHeaders, { MARZPAY_WEBHOOK_SECRET: secret }).ok).toBe(false);

    const missingHeaders = new Headers();
    expect(verifyMarzPayWebhookSignature(rawBody, missingHeaders, { MARZPAY_WEBHOOK_SECRET: secret }).ok).toBe(false);

    // Timestamp replay window check (stale timestamp > 5 minutes old rejected)
    const staleTs = String(Math.floor(Date.now() / 1000) - 600);
    const staleSig = crypto.createHmac("sha256", secret).update(`${staleTs}.${rawBody}`).digest("hex");
    const staleHeaders = new Headers({
      "x-marzpay-timestamp": staleTs,
      "x-marzpay-signature": staleSig,
    });
    expect(verifyMarzPayWebhookSignature(rawBody, staleHeaders, { MARZPAY_WEBHOOK_SECRET: secret }).ok).toBe(false);
  });

  it("rejects payment settlement when provider amount, currency, or reference does not match expected order", async () => {
    const updateCalls: Array<Record<string, unknown>> = [];
    const insertCalls: Array<Record<string, unknown>> = [];

    vi.resetModules();
    vi.doMock("@/integrations/supabase/client.server", () => ({
      supabaseAdmin: {
        from: (table: string) => {
          if (table === "payments") {
            const paymentRow = {
              id: "pay-1",
              user_id: "user-1",
              plan_id: "plan-1",
              amount_ugx: 10000,
              status: "pending",
              reference: "expected-ref-1",
              provider_uuid: "prov-uuid-1",
              provider_reference: null,
              raw: null,
              subscription_plans: { duration_days: 30, code: "monthly", name: "Monthly" },
            };
            return {
              select: () => ({
                eq: () => ({
                  single: async () => ({ data: paymentRow, error: null }),
                  maybeSingle: async () => ({ data: paymentRow, error: null }),
                }),
              }),
              update: (payload: Record<string, unknown>) => {
                updateCalls.push(payload);
                return { eq: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }) };
              },
            };
          }
          if (table === "subscriptions") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: null }),
                  gt: () => ({
                    order: () => ({
                      limit: () => ({
                        maybeSingle: async () => ({ data: null }),
                      }),
                    }),
                  }),
                }),
              }),
              insert: (payload: Record<string, unknown>) => {
                insertCalls.push(payload);
                return Promise.resolve({ data: null, error: null });
              },
            };
          }
          return {
            insert: () => Promise.resolve({ data: null, error: null }),
          };
        },
      },
    }));

    vi.doMock("./marzpay.server", async (importOriginal) => {
      const orig = await importOriginal<typeof import("./marzpay.server")>();
      return {
        ...orig,
        marzGetCollection: async () => ({
          status: "completed" as const,
          amount: 500, // tampered / underpaid amount (expected 10000)
          currency: "UGX",
          reference: "expected-ref-1",
          providerReference: "momo-123",
          raw: { amount: 500 },
        }),
      };
    });

    const { settlePayment } = await import("./payment-settle.server");
    const status = await settlePayment("pay-1");
    expect(status).toBe("failed");
    expect(insertCalls.length).toBe(0); // Subscription MUST NOT be created on amount mismatch
    expect(updateCalls.some((u) => u["status"] === "failed")).toBe(true);

    vi.doUnmock("@/integrations/supabase/client.server");
    vi.doUnmock("./marzpay.server");
  });
});

describe("Phase 4 — Structured Security Logging & Secret/PII Redaction", () => {
  it("redacts passwords, tokens, JWTs, cookies, API keys, and masks emails/phones/IPs", () => {
    const fakeEnv = {
      SUPABASE_SERVICE_ROLE_KEY: "sb_secret_super_secret_value_12345",
      MARZPAY_API_SECRET: "marz_secret_987654321",
    };

    const req = new Request("https://moviestream.test/api/mobile/auth", {
      method: "POST",
      headers: {
        "x-forwarded-for": "198.51.100.42",
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
        cookie: "sb-access-token=secret-cookie",
      },
    });

    const event = buildStructuredSecurityEvent(
      {
        event: "auth.login_failed",
        severity: "warn",
        request: req,
        identifier: "alice.secret@example.com",
        statusCode: 401,
        reason: "Failed with key sb_secret_super_secret_value_12345",
        details: {
          password: "MySuperPassword!",
          jwt: "eyJhbGciOiJIUzI1NiJ9.aaa.bbb",
          apiKey: "marz_secret_987654321",
          cookie: "session=xyz",
          phone: "+256772123456",
          nested: { cardNumber: "4111111111111111", note: "safe text" },
        },
      },
      fakeEnv,
    );

    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("MySuperPassword!");
    expect(serialized).not.toContain("sb_secret_super_secret_value_12345");
    expect(serialized).not.toContain("marz_secret_987654321");
    expect(serialized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(serialized).not.toContain("secret-cookie");
    expect(serialized).not.toContain("4111111111111111");
    expect(serialized).not.toContain("alice.secret@example.com");
    expect(serialized).not.toContain("+256772123456");
    expect(serialized).not.toContain("198.51.100.42");

    expect(event.ipHint).toBe("198.51.100.0/24");
    expect(event.identifierHint).toBe("a***@example.com");
    expect(maskIpForLog("2001:db8:abcd:12::1")).toBe("2001:db8:abcd::/48");
    expect(maskIdentifierForLog("+256772123456")).toBe("256***56");
    expect(redactLogValue({ token: "abc", ok: true })).toEqual({ token: "[REDACTED]", ok: true });
  });
});
