import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyMarzPayWebhookSignature } from "@/lib/marzpay.server";
import { validateReawapBaseUrl } from "@/lib/whatsapp-welcome.server";
import {
  _resetMemoryRateLimitsForTests,
  checkRateLimit,
} from "@/lib/rate-limit.server";
import { StrictIdentifierSchema } from "@/lib/validation.server";
import { getPublicSiteOrigin, resolveTrustedEmailSiteOrigin } from "@/lib/env.server";
import { recordPreviewBeat } from "@/lib/access.server";

describe("Batch 2 code-review security and reliability fixes", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    _resetMemoryRateLimitsForTests();
  });

  it("#2 triggers API re-verification when MarzPay secret is unset or legacy body signature has no timestamp, while rejecting invalid/stale signatures", () => {
    const rawBody = JSON.stringify({ status: "completed", reference: "ref-1" });
    const nowSec = String(Math.floor(Date.now() / 1000));
    const oldSec = String(Math.floor(Date.now() / 1000) - 3600);
    const secret = "test-webhook-secret-123";

    // When secret is unset, allow handler to run API verification without trusting the webhook body
    const unsetRes = verifyMarzPayWebhookSignature(
      rawBody,
      new Headers({ "x-marzpay-signature": "abc", "x-marzpay-timestamp": nowSec }),
      {},
    );
    expect(unsetRes.ok).toBe(true);
    if (unsetRes.ok) expect(unsetRes.verified).toBe(false);

    const validSig = crypto
      .createHmac("sha256", secret)
      .update(`${nowSec}.${rawBody}`)
      .digest("hex");
    const rawBodySig = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

    // Valid legacy raw-body HMAC without timestamp is accepted as unverified (forces API re-check)
    const legacyRes = verifyMarzPayWebhookSignature(
      rawBody,
      new Headers({ "x-marzpay-signature": rawBodySig }),
      { MARZPAY_WEBHOOK_SECRET: secret },
    );
    expect(legacyRes.ok).toBe(true);
    if (legacyRes.ok) expect(legacyRes.verified).toBe(false);

    // Invalid signature without timestamp must still be rejected when secret is set
    expect(
      verifyMarzPayWebhookSignature(
        rawBody,
        new Headers({ "x-marzpay-signature": "bad-sig" }),
        { MARZPAY_WEBHOOK_SECRET: secret },
      ).ok,
    ).toBe(false);

    // Stale timestamp must be rejected
    const staleSig = crypto
      .createHmac("sha256", secret)
      .update(`${oldSec}.${rawBody}`)
      .digest("hex");
    expect(
      verifyMarzPayWebhookSignature(
        rawBody,
        new Headers({ "x-marzpay-signature": staleSig, "x-marzpay-timestamp": oldSec }),
        { MARZPAY_WEBHOOK_SECRET: secret },
      ).ok,
    ).toBe(false);

    // Valid fresh timestamp + signature is accepted as fully verified
    const verifiedRes = verifyMarzPayWebhookSignature(
      rawBody,
      new Headers({ "x-marzpay-signature": validSig, "x-marzpay-timestamp": nowSec }),
      { MARZPAY_WEBHOOK_SECRET: secret },
    );
    expect(verifiedRes.ok).toBe(true);
    if (verifiedRes.ok) expect(verifiedRes.verified).toBe(true);
  });

  it("#6 restricts Reawap base URL strictly to allowed Reawap hosts", () => {
    expect(validateReawapBaseUrl("https://api.reawap.com/v1")).toBe("https://api.reawap.com/v1");
    expect(validateReawapBaseUrl("https://reawap.com")).toBe("https://reawap.com");
    expect(validateReawapBaseUrl("https://evil.example.com")).toBeNull();
    expect(validateReawapBaseUrl("https://169.254.169.254/latest/meta-data")).toBeNull();
    expect(validateReawapBaseUrl("http://reawap.com")).toBeNull();
  });

  it("#7 isolates auth rate-limit buckets from general API churn", async () => {
    _resetMemoryRateLimitsForTests();
    const authSubject = "auth-isolated-ip-1";
    for (let i = 0; i < 6; i++) {
      await checkRateLimit("auth_login_ip", authSubject);
    }

    // Flood general_api with distinct subjects to trigger eviction pressure
    for (let i = 0; i < 50; i++) {
      await checkRateLimit("general_api", `flood-ip-${i}:__unknown__`);
    }

    // Auth bucket must still remember prior hits
    const afterFlood = await checkRateLimit("auth_login_ip", authSubject);
    expect(afterFlood.remaining).toBeLessThanOrEqual(afterFlood.limit - 6);
  });

  it("#11 StrictIdentifierSchema validates deterministically across repeated calls", () => {
    for (let i = 0; i < 10; i++) {
      expect(StrictIdentifierSchema.safeParse("valid-id_123").success).toBe(true);
      expect(StrictIdentifierSchema.safeParse("bad\u0007id").success).toBe(false);
    }
  });

  it("#12 ignores untrusted host headers in production, accepts allow-listed hosts, and blocks localhost email links", () => {
    process.env["NODE_ENV"] = "production";
    delete process.env["PUBLIC_SITE_URL"];
    delete process.env["VITE_PUBLIC_SITE_URL"];
    delete process.env["APP_URL"];
    delete process.env["VITE_APP_URL"];
    delete process.env["SITE_URL"];
    delete process.env["VERCEL_PROJECT_PRODUCTION_URL"];
    delete process.env["VERCEL_URL"];
    delete process.env["CORS_ALLOWED_ORIGINS"];

    const req = new Request("https://attacker.invalid/auth", {
      headers: {
        host: "attacker.invalid",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
      },
    });
    const origin = getPublicSiteOrigin(req);
    expect(origin).not.toContain("attacker.invalid");
    expect(origin).not.toContain("evil.example");
    // Email helper must refuse returning a broken localhost link in production
    expect(resolveTrustedEmailSiteOrigin(req)).toBeNull();

    // Built-in site domain works even without PUBLIC_SITE_URL
    const prodReq = new Request("https://moviestream.uk/auth", {
      headers: {
        host: "moviestream.uk",
        "x-forwarded-proto": "https",
      },
    });
    expect(resolveTrustedEmailSiteOrigin(prodReq)).toBe("https://moviestream.uk");

    // CORS_ALLOWED_ORIGINS host is also permitted
    process.env["CORS_ALLOWED_ORIGINS"] = "https://watch.example.org";
    const corsReq = new Request("https://watch.example.org/auth", {
      headers: {
        host: "watch.example.org",
        "x-forwarded-proto": "https",
      },
    });
    expect(resolveTrustedEmailSiteOrigin(corsReq)).toBe("https://watch.example.org");
  });

  it("#43 returns null remaining instead of MAX_SAFE_INTEGER for unlimited subscribers", async () => {
    const fakeAdmin = {
      rpc: async () => ({ data: false, error: null }),
      from: (table: string) => ({
        upsert: async () => ({ error: null }),
        select: () => ({
          in: async () => ({
            data: table === "payments" ? [{ id: "pay-1", status: "successful" }] : [],
            error: null,
          }),
          eq: () => ({
            order: () => ({
              limit: async () => ({
                data:
                  table === "subscriptions"
                    ? [
                        {
                          id: "sub-1",
                          plan_id: "plan-1",
                          plan_name: "Monthly",
                          payment_id: "pay-1",
                          starts_at: new Date(Date.now() - 86_400_000).toISOString(),
                          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                          cancelled_at: null,
                        },
                      ]
                    : [],
                error: null,
              }),
            }),
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      }),
    } as unknown as Parameters<typeof recordPreviewBeat>[0];

    const res = await recordPreviewBeat(fakeAdmin, "user-paid", "tick");
    expect(res).toEqual({ remaining: null, unlimited: true });
  });

  it("#1/#4/#5/#8/#28 new SQL migrations exist with expected security clauses and duplicate guards", () => {
    const m0 = fs.readFileSync(
      path.resolve("supabase/migrations/20261231000004_db_concurrency_withdrawals_and_promos.sql"),
      "utf8",
    );
    expect(m0).toContain("idx_referral_withdrawals_one_active_per_user");
    expect(m0).toContain("RAISE NOTICE");

    const m1 = fs.readFileSync(
      path.resolve("supabase/migrations/20261231000006_profiles_update_and_uniques.sql"),
      "utf8",
    );
    expect(m1).toMatch(/REVOKE\s+UPDATE\s+ON\s+(?:TABLE\s+)?public\.profiles/i);
    expect(m1).toContain("normalize_profile_email");
    expect(m1).toContain("normalize_profile_phone");
    expect(m1).toContain("idx_referral_rewards_one_active_per_referred_user");
    expect(m1).toContain("idx_profiles_unique_nonempty_phone");
    expect(m1).toContain("RAISE NOTICE");

    const m2 = fs.readFileSync(
      path.resolve("supabase/migrations/20261231000007_atomic_device_limit.sql"),
      "utf8",
    );
    expect(m2).toContain("register_user_device_atomic");
    expect(m2).toContain("pg_advisory_xact_lock");
    expect(m2).not.toContain("IF FOUND AND v_existing.id IS NOT NULL");

    const m3 = fs.readFileSync(
      path.resolve("supabase/migrations/20261231000008_sync_locks.sql"),
      "utf8",
    );
    expect(m3).toContain("ENABLE ROW LEVEL SECURITY");
    expect(m3).toContain("acquire_sync_lock");
    expect(m3).toContain("release_sync_lock");
  });

  it("#20 supplied movie links file path is no longer inside public/", () => {
    const src = fs.readFileSync(path.resolve("src/lib/direct-cdn.server.ts"), "utf8");
    expect(src).not.toContain('"public/assets/aistudio/movieslinks_9665087a.txt"');
    expect(src).toContain("data/private/movieslinks_9665087a.txt");
  });
});
