import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_LOCKED_MESSAGE,
  GENERIC_LOGIN_FAILURE_MESSAGE,
  _resetAuthSecurityForTests,
  checkAccountLockout,
  computeProgressiveLockoutSeconds,
  formatLockoutRemainingTime,
  normalizeEmailForSecurity,
  recordFailedLoginAttempt,
  resetAccountLockout,
} from "./auth-security.server";
import {
  _resetMemoryRateLimitsForTests,
  checkRateLimit,
  getClientIpAddress,
  parseValidIpAddress,
} from "./rate-limit.server";
import {
  _resetSecurityEventsForTests,
  getRecentInMemorySecurityEvents,
} from "./security-log.server";
import { handleWebAuthRequest, type WebAuthHandlerDeps } from "@/routes/api/auth";

function makeAuthRequest(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Request {
  return new Request("https://moviestream.ug/api/auth", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-vercel-forwarded-for": "198.51.100.10",
      "user-agent": "VitestAuthSecurity/1.0",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function createMockAuthDeps(options?: {
  nowRef?: { current: number };
  users?: Record<string, { id: string; password: string; isAdmin?: boolean }>;
}): WebAuthHandlerDeps {
  const users = options?.users ?? {
    "alice@example.com": { id: "user-alice-1", password: "CorrectPassword!23" },
    "admin@moviestream.ug": {
      id: "user-admin-1",
      password: "AdminSecretPassword!99",
      isAdmin: true,
    },
  };

  return {
    nowMs: () => options?.nowRef?.current ?? Date.now(),
    resolveUserSecurityMeta: async (email) => {
      const u = users[email];
      return { userId: u?.id ?? null, isAdmin: Boolean(u?.isAdmin) };
    },
    authenticateWithPassword: async (email, password) => {
      const u = users[email];
      if (!u || u.password !== password) return { ok: false };
      return {
        ok: true,
        session: {
          access_token: `mock-access-${u.id}`,
          refresh_token: `mock-refresh-${u.id}`,
          expires_in: 3600,
        },
        user: { id: u.id, email },
      };
    },
    registerAccount: async ({ email }) => ({
      ok: true,
      session: null,
      user: null,
      duplicateOrHidden: Boolean(users[email]),
    }),
    requestPasswordReset: async () => {},
    resendVerificationEmail: async () => {},
    verifyOtpCode: async ({ email, token }) => {
      if (token === "123456" && users[email]) {
        return {
          ok: true,
          session: {
            access_token: "otp-access",
            refresh_token: "otp-refresh",
            expires_in: 3600,
          },
          user: { id: users[email]!.id, email },
        };
      }
      return { ok: false };
    },
  };
}

describe("Production Account Lockout & IP Rate-Limiting Security Suite", () => {
  beforeEach(() => {
    _resetAuthSecurityForTests();
    _resetMemoryRateLimitsForTests();
    _resetSecurityEventsForTests();
    process.env["VERCEL"] = "1";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env["VERCEL"];
    delete process.env["UPSTASH_REDIS_REST_URL"];
    delete process.env["UPSTASH_REDIS_REST_TOKEN"];
  });

  // ============================================================================
  // 1. Five consecutive incorrect passwords + email normalization + anti-enumeration
  // ============================================================================
  it("1. locks an account for 15 minutes after 5 consecutive incorrect passwords with exact UX copy and email normalization", async () => {
    const nowRef = { current: 1_750_000_000_000 };
    const deps = createMockAuthDeps({ nowRef });

    // Vary casing, whitespace, and invisible zero-width characters to ensure normalization prevents bypass
    const emailVariants = [
      "alice@example.com",
      "  ALICE@EXAMPLE.COM  ",
      "Alice@Example.com",
      "alice\u200B@example.com",
      "ALICE@example.com",
    ];

    expect(normalizeEmailForSecurity("  ALICE\u200B@Example.COM ")).toBe("alice@example.com");

    // Attempts 1..4: generic 401 failure
    for (let i = 0; i < 4; i++) {
      const res = await handleWebAuthRequest(
        makeAuthRequest({
          action: "login",
          email: emailVariants[i],
          password: `WrongPassword${i}!`,
        }),
        deps,
      );
      expect(res.status).toBe(401);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe(GENERIC_LOGIN_FAILURE_MESSAGE);
    }

    // Attempt 5: triggers 15-minute temporary lockout (HTTP 429) with exact message
    const fifth = await handleWebAuthRequest(
      makeAuthRequest({
        action: "login",
        email: emailVariants[4],
        password: "WrongPassword5!",
      }),
      deps,
    );
    expect(fifth.status).toBe(429);
    const lockBody = (await fifth.json()) as {
      ok: boolean;
      code: string;
      error: string;
      retryAfterSeconds: number;
      remainingSeconds: number;
      lockedUntil: string;
    };
    expect(lockBody.ok).toBe(false);
    expect(lockBody.code).toBe("ACCOUNT_LOCKED");
    expect(lockBody.error).toBe(ACCOUNT_LOCKED_MESSAGE);
    expect(lockBody.remainingSeconds).toBe(900);
    expect(lockBody.retryAfterSeconds).toBe(900);
    expect(lockBody.lockedUntil).toBe(new Date(nowRef.current + 900_000).toISOString());

    // Verify anti-enumeration: non-existent email returns identical generic error & lockout behavior
    const unknownRes = await handleWebAuthRequest(
      makeAuthRequest(
        { action: "login", email: "nobody@example.com", password: "WrongPassword!" },
        { "x-vercel-forwarded-for": "198.51.100.11" },
      ),
      deps,
    );
    expect(unknownRes.status).toBe(401);
    const unknownBody = (await unknownRes.json()) as { error: string };
    expect(unknownBody.error).toBe(GENERIC_LOGIN_FAILURE_MESSAGE);
  });

  // ============================================================================
  // 2. Login during an active lockout (per email+IP; other IPs stay unlocked)
  // ============================================================================
  it("2. blocks the locked email+IP even with the correct password while allowing another IP", async () => {
    const nowRef = { current: 1_750_000_000_000 };
    const deps = createMockAuthDeps({ nowRef });

    // Trigger 5 consecutive failures from attacker IP 198.51.100.10
    for (let i = 0; i < 5; i++) {
      await handleWebAuthRequest(
        makeAuthRequest({ action: "login", email: "alice@example.com", password: "bad" }),
        deps,
      );
    }

    // Advance 3 minutes (12 minutes remaining): SAME IP is blocked even with the CORRECT password
    nowRef.current += 3 * 60_000;
    const sameIpRes = await handleWebAuthRequest(
      makeAuthRequest({
        action: "login",
        email: "alice@example.com",
        password: "CorrectPassword!23",
      }),
      deps,
    );
    expect(sameIpRes.status).toBe(429);
    const body = (await sameIpRes.json()) as {
      code: string;
      error: string;
      remainingSeconds: number;
    };
    expect(body.code).toBe("ACCOUNT_LOCKED");
    expect(body.error).toBe(ACCOUNT_LOCKED_MESSAGE);
    expect(body.remainingSeconds).toBe(12 * 60);
    expect(formatLockoutRemainingTime(body.remainingSeconds)).toBe("12 minutes");

    // Legitimate user from a DIFFERENT IP is NOT locked out by the attacker's 5 failures
    const otherIpRes = await handleWebAuthRequest(
      makeAuthRequest(
        { action: "login", email: "alice@example.com", password: "CorrectPassword!23" },
        { "x-vercel-forwarded-for": "203.0.113.55" },
      ),
      deps,
    );
    expect(otherIpRes.status).toBe(200);
  });

  // ============================================================================
  // 3. Login after lockout expiration + progressive escalation (15m -> 30m -> 1h)
  // ============================================================================
  it("3. automatically expires temporary lockouts and escalates progressively (15m -> 30m -> 1h) without permanent lock", async () => {
    const nowRef = { current: 1_750_000_000_000 };
    const deps = createMockAuthDeps({ nowRef });

    expect(computeProgressiveLockoutSeconds(1)).toBe(15 * 60);
    expect(computeProgressiveLockoutSeconds(2)).toBe(30 * 60);
    expect(computeProgressiveLockoutSeconds(3)).toBe(60 * 60);
    expect(computeProgressiveLockoutSeconds(4)).toBe(60 * 60); // capped at 1h, never permanent

    const targetIp = "198.51.100.20";
    // Round 1: 5 failures from same IP -> 15m (900s) lockout
    for (let i = 0; i < 5; i++) {
      await handleWebAuthRequest(
        makeAuthRequest(
          { action: "login", email: "alice@example.com", password: "wrong" },
          { "x-vercel-forwarded-for": targetIp },
        ),
        deps,
      );
    }
    let state = await checkAccountLockout({
      email: "alice@example.com",
      ip: targetIp,
      nowMs: nowRef.current,
    });
    expect(state.isLocked).toBe(true);
    expect(state.lockoutLevel).toBe(1);
    expect(state.remainingSeconds).toBe(15 * 60);

    // Advance 15m + 1s -> lockout automatically expires
    nowRef.current += 15 * 60_000 + 1000;
    state = await checkAccountLockout({
      email: "alice@example.com",
      ip: targetIp,
      nowMs: nowRef.current,
    });
    expect(state.isLocked).toBe(false);

    // Round 2: 5 more consecutive failures from same IP -> escalates to 30m (1800s)
    let lastRes!: Response;
    for (let i = 0; i < 5; i++) {
      lastRes = await handleWebAuthRequest(
        makeAuthRequest(
          { action: "login", email: "alice@example.com", password: "wrong" },
          { "x-vercel-forwarded-for": targetIp },
        ),
        deps,
      );
    }
    expect(lastRes.status).toBe(429);
    const tier2 = (await lastRes.json()) as { remainingSeconds: number };
    expect(tier2.remainingSeconds).toBe(30 * 60);

    // Advance 30m + 1s -> expires again
    nowRef.current += 30 * 60_000 + 1000;

    // Round 3: 5 more failures from same IP -> escalates to 1 hour (3600s)
    for (let i = 0; i < 5; i++) {
      lastRes = await handleWebAuthRequest(
        makeAuthRequest(
          { action: "login", email: "alice@example.com", password: "wrong" },
          { "x-vercel-forwarded-for": targetIp },
        ),
        deps,
      );
    }
    expect(lastRes.status).toBe(429);
    const tier3 = (await lastRes.json()) as { remainingSeconds: number };
    expect(tier3.remainingSeconds).toBe(60 * 60);

    // Advance 1h + 1s -> expires cleanly and valid login succeeds (never permanently locked!)
    nowRef.current += 60 * 60_000 + 1000;
    const recovered = await handleWebAuthRequest(
      makeAuthRequest(
        { action: "login", email: "alice@example.com", password: "CorrectPassword!23" },
        { "x-vercel-forwarded-for": targetIp },
      ),
      deps,
    );
    expect(recovered.status).toBe(200);
    const okJson = (await recovered.json()) as { ok: boolean; session: { access_token: string } };
    expect(okJson.ok).toBe(true);
    expect(okJson.session.access_token).toBe("mock-access-user-alice-1");
  });

  // ============================================================================
  // 4. Successful login and counter reset
  // ============================================================================
  it("4. resets failed-attempt counter and lockout level completely after a successful login", async () => {
    const nowRef = { current: 1_750_000_000_000 };
    const deps = createMockAuthDeps({ nowRef });

    // 4 consecutive failures (just shy of lockout)
    for (let i = 0; i < 4; i++) {
      const r = await handleWebAuthRequest(
        makeAuthRequest(
          { action: "login", email: "alice@example.com", password: "wrong" },
          { "x-vercel-forwarded-for": "198.51.100.101" },
        ),
        deps,
      );
      expect(r.status).toBe(401);
    }
    let state = await checkAccountLockout({ email: "alice@example.com", nowMs: nowRef.current });
    expect(state.failedAttempts).toBe(4);
    expect(state.isLocked).toBe(false);

    // Successful login resets counter back to 0
    const success = await handleWebAuthRequest(
      makeAuthRequest(
        { action: "login", email: "alice@example.com", password: "CorrectPassword!23" },
        { "x-vercel-forwarded-for": "198.51.100.101" },
      ),
      deps,
    );
    expect(success.status).toBe(200);

    state = await checkAccountLockout({ email: "alice@example.com", nowMs: nowRef.current });
    expect(state.failedAttempts).toBe(0);
    expect(state.lockoutLevel).toBe(0);
    expect(state.isLocked).toBe(false);

    // A subsequent single failure starts back at attempt #1 (not #5)
    const nextFail = await handleWebAuthRequest(
      makeAuthRequest(
        { action: "login", email: "alice@example.com", password: "wrong" },
        { "x-vercel-forwarded-for": "198.51.100.102" },
      ),
      deps,
    );
    expect(nextFail.status).toBe(401);
    state = await checkAccountLockout({ email: "alice@example.com", nowMs: nowRef.current });
    expect(state.failedAttempts).toBe(1);
    expect(state.isLocked).toBe(false);
  });

  // ============================================================================
  // 5. Multiple accounts attempting login from one IP (credential stuffing + adaptive limit)
  // ============================================================================
  it("5. rate-limits multiple accounts from one IP (max 10/15m) and applies stricter limits to suspicious spraying IPs", async () => {
    const nowRef = { current: 1_750_000_000_000 };
    const deps = createMockAuthDeps({ nowRef });
    const attackerIp = "203.0.113.77";

    const statuses: number[] = [];
    // Attempt logins across 11 distinct accounts from the exact same IP
    for (let i = 1; i <= 11; i++) {
      const res = await handleWebAuthRequest(
        makeAuthRequest(
          { action: "login", email: `victim${i}@example.com`, password: "Password123!" },
          { "x-vercel-forwarded-for": attackerIp },
        ),
        deps,
      );
      statuses.push(res.status);
    }

    // Because targeting >=4 distinct accounts marks the IP suspicious (halving effective limit from 10 -> 5),
    // the IP is blocked EVEN EARLIER than 10 attempts, and definitely never allowed more than 10!
    const allowedCount = statuses.filter((s) => s === 401).length;
    const blockedCount = statuses.filter((s) => s === 429).length;
    expect(allowedCount).toBeLessThanOrEqual(10);
    expect(allowedCount).toBeLessThanOrEqual(6); // adaptive suspicious IP throttling kicked in!
    expect(blockedCount).toBeGreaterThanOrEqual(5);

    const events = getRecentInMemorySecurityEvents(50);
    expect(events.some((e) => e.event === "auth.suspicious_ip")).toBe(true);
  });

  // ============================================================================
  // 6. Distributed Vercel requests (Upstash Redis shared state + trusted proxy IP handling)
  // ============================================================================
  it("6. enforces distributed rate limits across Vercel serverless instances via Upstash Redis and rejects spoofed IP headers", async () => {
    // Part A: Trusted Vercel proxy IP extraction & anti-spoofing
    expect(parseValidIpAddress("203.0.113.9")).toBe("203.0.113.9");
    expect(parseValidIpAddress("not-an-ip; DROP TABLE")).toBeNull();

    delete process.env["VERCEL"];
    const nonVercelSpoof = new Request("https://moviestream.ug/api/auth", {
      headers: {
        // On non-Vercel hosts, attacker-supplied x-vercel-forwarded-for must be ignored
        "x-forwarded-for": "1.2.3.4, 198.51.100.88",
        "x-vercel-forwarded-for": "198.51.100.77",
      },
    });
    expect(getClientIpAddress(nonVercelSpoof)).toBe("198.51.100.88");

    process.env["VERCEL"] = "1";
    const vercelReq = new Request("https://moviestream.ug/api/auth", {
      headers: {
        "x-forwarded-for": "1.2.3.4",
        "x-vercel-forwarded-for": "198.51.100.77",
      },
    });
    expect(getClientIpAddress(vercelReq)).toBe("198.51.100.77");

    // Part B: Simulated Upstash Redis shared across 2 separate serverless instances
    process.env["UPSTASH_REDIS_REST_URL"] = "https://redis.upstash.test";
    process.env["UPSTASH_REDIS_REST_TOKEN"] = "test-upstash-token-secret";

    const redisCounters = new Map<string, { count: number; expiresAt: number }>();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const commands = JSON.parse(String(init?.body ?? "[]")) as unknown[][];
      const results = commands.map((cmd) => {
        const op = String(cmd[0]).toUpperCase();
        if (op === "EVAL") {
          // Real Lua layout: ["EVAL", script, 2, key, lockKey, maxRequests, windowMs, lockoutMs, consume]
          const key = String(cmd[3]);
          const limit = Number(cmd[5]);
          const windowMs = Number(cmd[6]);
          const lockoutMs = Number(cmd[7] ?? 0);
          const consume = Number(cmd[8] ?? 1);
          const now = Date.now();
          let entry = redisCounters.get(key);
          if (!entry || entry.expiresAt <= now) {
            entry = { count: 0, expiresAt: now + windowMs };
            redisCounters.set(key, entry);
          }
          if (consume === 1) entry.count += 1;
          const allowed = entry.count <= limit ? 1 : 0;
          const ttlMs = allowed ? Math.max(1, entry.expiresAt - now) : (lockoutMs || windowMs);
          return { result: [allowed, entry.count, ttlMs] };
        }
        return { result: null };
      });
      return new Response(JSON.stringify(results), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    // Instance A consumes 6 login IP requests
    for (let i = 0; i < 6; i++) {
      const res = await checkRateLimit("auth_login_ip", "198.51.100.200");
      expect(res.allowed).toBe(true);
      expect(res.backend).toBe("upstash");
    }

    // Simulate cold-start Instance B by wiping all local in-memory rate-limit maps
    _resetMemoryRateLimitsForTests();

    // Instance B consumes 4 more (total = 10 -> allowed)
    for (let i = 0; i < 4; i++) {
      const res = await checkRateLimit("auth_login_ip", "198.51.100.200");
      expect(res.allowed).toBe(true);
      expect(res.backend).toBe("upstash");
    }

    // Instance B's 11th request across distributed instances is blocked!
    const eleventh = await checkRateLimit("auth_login_ip", "198.51.100.200");
    expect(eleventh.allowed).toBe(false);
    expect(eleventh.backend).toBe("upstash");
    expect(fetchSpy).toHaveBeenCalled();
  });

  // ============================================================================
  // 7. Password reset, registration, OTP, and email verification rate limiting
  // ============================================================================
  it("7. enforces IP rate limits on password reset (5/hr), registration (5/hr), OTP (10/15m), and email verification (5/hr)", async () => {
    const nowRef = { current: 1_750_000_000_000 };
    const deps = createMockAuthDeps({ nowRef });

    // Password reset: max 5/IP/hr
    for (let i = 1; i <= 5; i++) {
      const res = await handleWebAuthRequest(
        makeAuthRequest(
          { action: "forgot-password", email: `reset-user-${i}@example.com` },
          { "x-vercel-forwarded-for": "198.51.100.120" },
        ),
        deps,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; message: string };
      expect(body.ok).toBe(true);
      expect(body.message).toContain("If an account exists");
    }
    const sixthReset = await handleWebAuthRequest(
      makeAuthRequest(
        { action: "forgot-password", email: "reset-user-6@example.com" },
        { "x-vercel-forwarded-for": "198.51.100.120" },
      ),
      deps,
    );
    expect(sixthReset.status).toBe(429);

    // Registration: max 5/IP/hr
    for (let i = 1; i <= 5; i++) {
      const res = await handleWebAuthRequest(
        makeAuthRequest(
          {
            action: "signup",
            email: `new-user-${i}@example.com`,
            password: "StrongPassword!123",
            fullName: "Test User",
          },
          { "x-vercel-forwarded-for": "198.51.100.121" },
        ),
        deps,
      );
      expect(res.status).toBe(200);
    }
    const sixthSignup = await handleWebAuthRequest(
      makeAuthRequest(
        {
          action: "signup",
          email: "new-user-6@example.com",
          password: "StrongPassword!123",
          fullName: "Test User",
        },
        { "x-vercel-forwarded-for": "198.51.100.121" },
      ),
      deps,
    );
    expect(sixthSignup.status).toBe(429);

    // Email verification resend: max 5/IP/hr
    for (let i = 1; i <= 5; i++) {
      const res = await handleWebAuthRequest(
        makeAuthRequest(
          { action: "resend-verification", email: `verify-user-${i}@example.com` },
          { "x-vercel-forwarded-for": "198.51.100.122" },
        ),
        deps,
      );
      expect(res.status).toBe(200);
    }
    const sixthVerifyResend = await handleWebAuthRequest(
      makeAuthRequest(
        { action: "resend-verification", email: "verify-user-6@example.com" },
        { "x-vercel-forwarded-for": "198.51.100.122" },
      ),
      deps,
    );
    expect(sixthVerifyResend.status).toBe(429);

    // OTP verification: max 5/account/15m
    for (let i = 1; i <= 5; i++) {
      const res = await handleWebAuthRequest(
        makeAuthRequest(
          { action: "verify-otp", email: "alice@example.com", token: `00000${i}`, type: "email" },
          { "x-vercel-forwarded-for": `198.51.100.${130 + i}` },
        ),
        deps,
      );
      expect(res.status).toBe(401);
    }
    const sixthOtp = await handleWebAuthRequest(
      makeAuthRequest(
        { action: "verify-otp", email: "alice@example.com", token: "000006", type: "email" },
        { "x-vercel-forwarded-for": "198.51.100.139" },
      ),
      deps,
    );
    expect(sixthOtp.status).toBe(429);
  });

  // ============================================================================
  // 8. Concurrent login attempts (atomic race-condition protection)
  // ============================================================================
  it("8. handles 12 concurrent failed login attempts from same IP atomically and enforces 25-fail global cap across distinct IPs", async () => {
    const nowMs = 1_750_000_000_000;
    const sameIpResults = await Promise.all(
      Array.from({ length: 12 }, () =>
        recordFailedLoginAttempt({
          email: "concurrent@example.com",
          ip: "198.51.100.150",
          nowMs,
        }),
      ),
    );

    const unlockedBeforeThreshold = sameIpResults.filter((r) => !r.isLocked);
    const newlyLocked = sameIpResults.filter((r) => r.newlyLocked);
    const lockedTotal = sameIpResults.filter((r) => r.isLocked);

    // Strictly 4 unlocked attempts (1..4), exactly 1 transition to locked (#5), and 8 locked results (#5..#12)
    expect(unlockedBeforeThreshold).toHaveLength(4);
    expect(newlyLocked).toHaveLength(1);
    expect(lockedTotal).toHaveLength(8);

    const scopedFinal = await checkAccountLockout({
      email: "concurrent@example.com",
      ip: "198.51.100.150",
      nowMs,
    });
    expect(scopedFinal.isLocked).toBe(true);
    expect(scopedFinal.failedAttempts).toBe(5);
    expect(scopedFinal.lockoutLevel).toBe(1);
    expect(scopedFinal.remainingSeconds).toBe(15 * 60);

    // A different IP is still unlocked after only 12 fails from one IP
    const otherIp = await checkAccountLockout({
      email: "concurrent@example.com",
      ip: "198.51.100.199",
      nowMs,
    });
    expect(otherIp.isLocked).toBe(false);

    // 25 failures spread across distinct IPs trigger the slower global account lockout
    for (let i = 1; i <= 25; i++) {
      await recordFailedLoginAttempt({
        email: "distributed@example.com",
        ip: `203.0.113.${i}`,
        nowMs,
      });
    }
    const globalState = await checkAccountLockout({
      email: "distributed@example.com",
      ip: "198.51.100.250",
      nowMs,
    });
    expect(globalState.isLocked).toBe(true);

    await resetAccountLockout({ email: "concurrent@example.com", ip: "198.51.100.150" });
    await resetAccountLockout({ email: "distributed@example.com" });
  });

  // ============================================================================
  // 9. Admin account protection & zero credential leakage in security logs
  // ============================================================================
  it("9. protects admin accounts with identical lockouts, logs high/critical admin alerts, and never logs passwords or tokens", async () => {
    const nowRef = { current: 1_750_000_000_000 };
    const deps = createMockAuthDeps({ nowRef });
    const secretPasswordAttempt = "SuperSecretAdminGuess!98765";

    for (let i = 0; i < 4; i++) {
      const res = await handleWebAuthRequest(
        makeAuthRequest(
          { action: "login", email: "admin@moviestream.ug", password: secretPasswordAttempt },
          { "x-vercel-forwarded-for": "198.51.100.180" },
        ),
        deps,
      );
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: string };
      // Must NOT leak that this email is an admin account
      expect(body.error).toBe(GENERIC_LOGIN_FAILURE_MESSAGE);
      expect(body.error.toLowerCase()).not.toContain("admin");
    }

    // 5th failure locks the admin account with identical user-facing lockout message
    const lockRes = await handleWebAuthRequest(
      makeAuthRequest(
        { action: "login", email: "admin@moviestream.ug", password: secretPasswordAttempt },
        { "x-vercel-forwarded-for": "198.51.100.180" },
      ),
      deps,
    );
    expect(lockRes.status).toBe(429);
    const lockJson = (await lockRes.json()) as { code: string; error: string };
    expect(lockJson.code).toBe("ACCOUNT_LOCKED");
    expect(lockJson.error).toBe(ACCOUNT_LOCKED_MESSAGE);

    // Inspect emitted security events: admin-targeted events are high/critical and NEVER expose passwords/tokens
    const events = getRecentInMemorySecurityEvents(20);
    expect(events.some((e) => e.event === "auth.admin_login_failed" && e.severity === "high")).toBe(
      true,
    );
    expect(
      events.some((e) => e.event === "auth.admin_login_lockout" && e.severity === "critical"),
    ).toBe(true);

    const serializedLogs = JSON.stringify(events);
    expect(serializedLogs).not.toContain(secretPasswordAttempt);
    expect(serializedLogs).not.toContain("AdminSecretPassword!99");
    expect(serializedLogs).not.toContain("admin@moviestream.ug"); // email masked as a***@moviestream.ug
    expect(serializedLogs).toContain("a***@moviestream.ug");
  });
});
