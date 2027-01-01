import { describe, expect, it } from "vitest";
import {
  EXPECTED_ENV_VARS,
  getEnvPresenceSummary,
  getPublicSiteOrigin,
  getServerEnv,
  hydrateRuntimeEnv,
} from "./env.server";
import {
  buildSupabasePoolerCandidateBatches,
  formatDrizzleConnectionError,
  getDatabaseUrl,
  normalizeDatabaseUrl,
  rewriteDirectUrlToPooler,
} from "./db.server";

describe("Server environment configuration helpers", () => {
  it("reads trimmed server environment variables, strips accidental outer quotes, and ignores blank strings", () => {
    const fakeEnv: Record<string, string | undefined> = {
      SUPABASE_URL: "  https://example.supabase.co  ",
      QUOTED_KEY: '"marz_live_key_123"',
      SINGLE_QUOTED_URL: "'https://moviestream.uk'",
      EMPTY_VAR: "   ",
      MISSING_VAR: undefined,
    };
    expect(getServerEnv("SUPABASE_URL", fakeEnv)).toBe("https://example.supabase.co");
    expect(getServerEnv("QUOTED_KEY", fakeEnv)).toBe("marz_live_key_123");
    expect(getServerEnv("SINGLE_QUOTED_URL", fakeEnv)).toBe("https://moviestream.uk");
    expect(getServerEnv("EMPTY_VAR", fakeEnv)).toBeUndefined();
    expect(getServerEnv("MISSING_VAR", fakeEnv)).toBeUndefined();
  });

  it("resolves canonical public origin across PUBLIC_SITE_URL, forwarded headers, and Vercel URLs", () => {
    const req = new Request("http://internal:3000/api/mobile/auth", {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "moviestream.ug",
      },
    });
    expect(
      getPublicSiteOrigin(req, { PUBLIC_SITE_URL: "https://watch.moviestream.ug/" }),
    ).toBe("https://watch.moviestream.ug");
    expect(getPublicSiteOrigin(req, {})).toBe("https://moviestream.ug");
    expect(
      getPublicSiteOrigin(undefined, { VERCEL_PROJECT_PRODUCTION_URL: "moviestream.vercel.app" }),
    ).toBe("https://moviestream.vercel.app");
    expect(getPublicSiteOrigin(undefined, { VERCEL_URL: "moviestream-preview.vercel.app" })).toBe(
      "https://moviestream-preview.vercel.app",
    );
    // Stale localhost PUBLIC_SITE_URL should never override a real Vercel host
    const vercelReq = new Request("http://internal/api/payments", {
      headers: {
        "x-forwarded-proto": "http",
        "x-forwarded-host": "moviestream-app.vercel.app:80",
      },
    });
    expect(
      getPublicSiteOrigin(vercelReq, { PUBLIC_SITE_URL: "http://localhost:3000" }),
    ).toBe("https://moviestream-app.vercel.app");
    // Bare hostname and accidentally quoted PUBLIC_SITE_URL normalize to https://
    expect(
      getPublicSiteOrigin(undefined, { PUBLIC_SITE_URL: "watch.moviestream.ug" }),
    ).toBe("https://watch.moviestream.ug");
    expect(
      getPublicSiteOrigin(undefined, { PUBLIC_SITE_URL: '"https://moviestream.uk/"' }),
    ).toBe("https://moviestream.uk");
  });

  it("bridges runtime worker bindings into process.env without overwriting existing secrets", () => {
    const original = process.env["TEST_ENV_BRIDGE_VAR"];
    try {
      process.env["TEST_ENV_BRIDGE_VAR"] = "existing-platform-value";
      hydrateRuntimeEnv({
        TEST_ENV_BRIDGE_VAR: "should-not-overwrite",
        TEST_ENV_BRIDGE_NEW: "bridged-value",
        NON_STRING: 12345,
      });
      expect(process.env["TEST_ENV_BRIDGE_VAR"]).toBe("existing-platform-value");
      expect(process.env["TEST_ENV_BRIDGE_NEW"]).toBe("bridged-value");
    } finally {
      if (original === undefined) delete process.env["TEST_ENV_BRIDGE_VAR"];
      else process.env["TEST_ENV_BRIDGE_VAR"] = original;
      delete process.env["TEST_ENV_BRIDGE_NEW"];
    }
  });

  it("reports strictly boolean presence flags and never leaks secret values", () => {
    const summary = getEnvPresenceSummary({
      SUPABASE_URL: "https://proj.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "super-secret-value-never-returned",
      MARZPAY_API_KEY: "",
    });
    for (const key of EXPECTED_ENV_VARS) {
      expect(typeof summary[key]).toBe("boolean");
    }
    expect(summary.SUPABASE_URL).toBe(true);
    expect(summary.SUPABASE_SERVICE_ROLE_KEY).toBe(true);
    expect(summary.MARZPAY_API_KEY).toBe(false);
    expect(JSON.stringify(summary)).not.toContain("super-secret-value");
  });

  it("normalizes DATABASE_URL quotes, special password chars, and Supavisor pooler usernames", () => {
    expect(
      normalizeDatabaseUrl(
        '"postgresql://postgres:p@ss#word?1@aws-0-eu-west-2.pooler.supabase.com:6543/postgres"',
        "exampleprojref",
      ),
    ).toBe(
      "postgresql://postgres.exampleprojref:p%40ss%23word%3F1@aws-0-eu-west-2.pooler.supabase.com:6543/postgres",
    );

    expect(
      getDatabaseUrl({
        SUPABASE_URL: "https://exampleprojref.supabase.co",
        DATABASE_URL: "copy postgresql://postgres:mysecret@aws-0-eu-west-2.pooler.supabase.com:6543/postgres",
      }),
    ).toBe("postgresql://postgres.exampleprojref:mysecret@aws-0-eu-west-2.pooler.supabase.com:6543/postgres");
  });

  it("formats actionable, secret-free Drizzle connection diagnostics", () => {
    const placeholderErr = formatDrizzleConnectionError(
      new Error("password authentication failed"),
      "postgresql://postgres:[YOUR-PASSWORD]@db.projref.supabase.co:5432/postgres",
    );
    expect(placeholderErr).toContain("[YOUR-PASSWORD]");

    const authErr = formatDrizzleConnectionError(
      new Error('password authentication failed for user "postgres"'),
      "postgresql://postgres:topsecret999@db.projref.supabase.co:5432/postgres",
    );
    expect(authErr).toContain("Password authentication failed");
    expect(authErr).toContain("Transaction Pooler URI");
    expect(authErr).not.toContain("topsecret999");

    const ipv6Err = formatDrizzleConnectionError(
      new Error("getaddrinfo ENOTFOUND db.projref.supabase.co"),
      "postgresql://postgres:topsecret999@db.projref.supabase.co:5432/postgres",
    );
    expect(ipv6Err).toContain("IPv6-only");
    expect(ipv6Err).toContain("pooler.supabase.com:6543");
    expect(ipv6Err).not.toContain("topsecret999");
  });

  it("rewrites IPv6-only direct Supabase URIs to IPv4 Supavisor Transaction Pooler candidates and prioritizes pooler env vars", () => {
    const direct = "postgresql://postgres:myPass%401@db.exampleprojref.supabase.co:5432/postgres";
    expect(rewriteDirectUrlToPooler(direct, "eu-west-2", "aws-0")).toBe(
      "postgresql://postgres.exampleprojref:myPass%401@aws-0-eu-west-2.pooler.supabase.com:6543/postgres",
    );

    const batches = buildSupabasePoolerCandidateBatches(direct, "eu-west-1");
    expect(batches.length).toBeGreaterThanOrEqual(3);
    expect(batches[0]).toEqual([
      "postgresql://postgres.exampleprojref:myPass%401@aws-0-eu-west-1.pooler.supabase.com:6543/postgres",
      "postgresql://postgres.exampleprojref:myPass%401@aws-1-eu-west-1.pooler.supabase.com:6543/postgres",
    ]);

    // Prefers IPv4 pooler env var (e.g. POSTGRES_PRISMA_URL / DATABASE_POOLER_URL) over IPv6 direct DATABASE_URL
    expect(
      getDatabaseUrl({
        SUPABASE_URL: "https://exampleprojref.supabase.co",
        DATABASE_URL: direct,
        POSTGRES_PRISMA_URL:
          "postgresql://postgres.exampleprojref:myPass%401@aws-0-eu-west-2.pooler.supabase.com:6543/postgres",
      }),
    ).toBe(
      "postgresql://postgres.exampleprojref:myPass%401@aws-0-eu-west-2.pooler.supabase.com:6543/postgres",
    );

    // Default batches include eu-central-2 (aws-0 and aws-1) in the very first batch
    const defaultBatches = buildSupabasePoolerCandidateBatches(direct);
    expect(defaultBatches[0]).toContain(
      "postgresql://postgres.exampleprojref:myPass%401@aws-1-eu-central-2.pooler.supabase.com:6543/postgres",
    );

    // Recognizes Supavisor's `(ENOTFOUND) tenant/user ... not found` message cleanly
    const tenantErr = formatDrizzleConnectionError(
      new Error("(ENOTFOUND) tenant/user postgres.exampleprojref not found"),
      "postgresql://postgres.exampleprojref:myPass%401@aws-0-eu-central-2.pooler.supabase.com:6543/postgres",
    );
    expect(tenantErr).toContain("Supabase pooler rejected user");
    expect(tenantErr).not.toContain("myPass");

    // Automatically rewrites direct URL when SUPABASE_DB_REGION is configured
    expect(
      getDatabaseUrl({
        SUPABASE_URL: "https://exampleprojref.supabase.co",
        DATABASE_URL: direct,
        SUPABASE_DB_REGION: "eu-west-2",
      }),
    ).toBe(
      "postgresql://postgres.exampleprojref:myPass%401@aws-0-eu-west-2.pooler.supabase.com:6543/postgres",
    );
  });
});
