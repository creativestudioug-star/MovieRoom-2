// Server-side rate limiting and brute-force cooldown protection.
// - Primary distributed store: Upstash Redis REST API (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
//   using atomic Lua EVAL scripts (with pipeline fallback) so limits work consistently across Vercel instances.
// - Fallback store: bounded in-memory sliding-window store (always active for dev / single-node / failover).
// - Adaptive suspicious-IP escalation: repeat offenders receive stricter limits and longer cooldowns.
// - Trusted proxy IP extraction for Vercel & Cloudflare: rejects client-spoofed leftmost X-Forwarded-For chains.
// - Strictly non-blocking: uses window counters & TTL lockouts — NEVER calls sleep() on request threads.

import crypto from "node:crypto";
import { getServerEnv } from "./env.server";

export type RateLimitScope =
  | "auth_login_ip"
  | "auth_login_account"
  | "auth_signup_ip"
  | "auth_signup_account"
  | "auth_reset_ip"
  | "auth_reset_account"
  | "auth_otp_ip"
  | "auth_otp_account"
  | "auth_verify_email_ip"
  | "auth_verify_email_account"
  | "auth_session_ip"
  | "auth_password_change"
  | "auth_refresh"
  | "payment_initiate_ip"
  | "payment_initiate_user"
  | "payment_status"
  | "promo_redeem"
  | "referral_withdraw"
  | "search"
  | "general_api";

export type RateLimitPolicy = {
  scope: RateLimitScope;
  maxRequests: number;
  windowMs: number;
  /** Optional cooldown duration (ms) applied once maxRequests is exceeded. Defaults to remaining window. */
  lockoutMs?: number;
};

export const RATE_LIMIT_POLICIES: Record<RateLimitScope, RateLimitPolicy> = {
  // Strict brute-force protection on authentication, OTP, email verification & account recovery
  auth_login_ip: { scope: "auth_login_ip", maxRequests: 10, windowMs: 15 * 60_000, lockoutMs: 15 * 60_000 },
  auth_login_account: { scope: "auth_login_account", maxRequests: 5, windowMs: 15 * 60_000, lockoutMs: 15 * 60_000 },
  auth_signup_ip: { scope: "auth_signup_ip", maxRequests: 5, windowMs: 60 * 60_000, lockoutMs: 60 * 60_000 },
  auth_signup_account: { scope: "auth_signup_account", maxRequests: 3, windowMs: 60 * 60_000, lockoutMs: 60 * 60_000 },
  auth_reset_ip: { scope: "auth_reset_ip", maxRequests: 5, windowMs: 60 * 60_000, lockoutMs: 60 * 60_000 },
  auth_reset_account: { scope: "auth_reset_account", maxRequests: 3, windowMs: 60 * 60_000, lockoutMs: 60 * 60_000 },
  auth_otp_ip: { scope: "auth_otp_ip", maxRequests: 10, windowMs: 15 * 60_000, lockoutMs: 15 * 60_000 },
  auth_otp_account: { scope: "auth_otp_account", maxRequests: 5, windowMs: 15 * 60_000, lockoutMs: 15 * 60_000 },
  auth_verify_email_ip: { scope: "auth_verify_email_ip", maxRequests: 5, windowMs: 60 * 60_000, lockoutMs: 60 * 60_000 },
  auth_verify_email_account: { scope: "auth_verify_email_account", maxRequests: 3, windowMs: 60 * 60_000, lockoutMs: 60 * 60_000 },
  auth_session_ip: { scope: "auth_session_ip", maxRequests: 30, windowMs: 15 * 60_000, lockoutMs: 15 * 60_000 },
  auth_password_change: { scope: "auth_password_change", maxRequests: 8, windowMs: 15 * 60_000, lockoutMs: 15 * 60_000 },
  auth_refresh: { scope: "auth_refresh", maxRequests: 40, windowMs: 15 * 60_000 },

  // Strict protection on payment & financial endpoints
  payment_initiate_ip: { scope: "payment_initiate_ip", maxRequests: 10, windowMs: 10 * 60_000, lockoutMs: 10 * 60_000 },
  payment_initiate_user: { scope: "payment_initiate_user", maxRequests: 5, windowMs: 10 * 60_000, lockoutMs: 10 * 60_000 },
  payment_status: { scope: "payment_status", maxRequests: 45, windowMs: 5 * 60_000 },
  promo_redeem: { scope: "promo_redeem", maxRequests: 8, windowMs: 10 * 60_000, lockoutMs: 10 * 60_000 },
  referral_withdraw: { scope: "referral_withdraw", maxRequests: 6, windowMs: 15 * 60_000, lockoutMs: 15 * 60_000 },

  // Non-disruptive limits for search and general REST endpoints (playback/media routes are exempt)
  search: { scope: "search", maxRequests: 90, windowMs: 60_000 },
  general_api: { scope: "general_api", maxRequests: 180, windowMs: 60_000 },
};

export type RateLimitResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
  backend: "upstash" | "memory";
  suspicious?: boolean;
};

type MemoryBucket = {
  count: number;
  windowEndsAtMs: number;
  blockedUntilMs: number;
};

type IpStrikeEntry = {
  strikes: number;
  expiresAtMs: number;
};

const MAX_MEMORY_BUCKETS = 12_000;
const IP_STRIKE_WINDOW_MS = 24 * 60 * 60_000; // 24h suspicion memory
const MAX_LOCKOUT_ESCALATION_MS = 60 * 60_000; // cap escalated IP cooldown at 1 hour

const globalRl = globalThis as unknown as {
  __msRateLimitBuckets?: Map<string, MemoryBucket>;
  __msAuthRateLimitBuckets?: Map<string, MemoryBucket>;
  __msIpStrikeBuckets?: Map<string, IpStrikeEntry>;
};
const memoryBuckets: Map<string, MemoryBucket> = (globalRl.__msRateLimitBuckets ??= new Map());
const authMemoryBuckets: Map<string, MemoryBucket> = (globalRl.__msAuthRateLimitBuckets ??= new Map());
const ipStrikeBuckets: Map<string, IpStrikeEntry> = (globalRl.__msIpStrikeBuckets ??= new Map());

function isAuthScope(scope: RateLimitScope): boolean {
  return scope.startsWith("auth_");
}

function getBucketStore(scope: RateLimitScope): Map<string, MemoryBucket> {
  return isAuthScope(scope) ? authMemoryBuckets : memoryBuckets;
}

export function hashKeySegment(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean) return "anon";
  return crypto.createHash("sha256").update(clean).digest("base64url").slice(0, 22);
}

function buildCompositeKey(scope: RateLimitScope, subject: string): string {
  return `ms:rl:v1:${scope}:${hashKeySegment(subject)}`;
}

function buildIpStrikeKey(ip: string): string {
  return `ms:rl:v1:strikes:${hashKeySegment(ip)}`;
}

export type UpstashConfig = {
  url: string;
  token: string;
};

export function resolveUpstashConfig(
  env: Record<string, string | undefined> = process.env,
): UpstashConfig | null {
  const rawUrl = getServerEnv("UPSTASH_REDIS_REST_URL", env);
  const token = getServerEnv("UPSTASH_REDIS_REST_TOKEN", env);
  if (!rawUrl || !token) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    return { url: parsed.origin + parsed.pathname.replace(/\/$/, ""), token };
  } catch {
    return null;
  }
}

export async function upstashPipeline(
  cfg: UpstashConfig,
  commands: Array<Array<string | number>>,
): Promise<Array<{ result?: unknown; error?: string }> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${cfg.url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(commands),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    return Array.isArray(data) ? (data as Array<{ result?: unknown; error?: string }>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Atomic Lua script executed on Upstash Redis so concurrent requests across Vercel serverless
 * instances can never race between INCR, PEXPIRE, and lockout key creation.
 * KEYS[1] = counter key, KEYS[2] = lock key
 * ARGV[1] = maxRequests, ARGV[2] = windowMs, ARGV[3] = lockoutMs, ARGV[4] = consume (1 or 0)
 * Returns: { allowed (1|0), count, pttlMs }
 */
const ATOMIC_RATE_LIMIT_LUA = `
local lockTtl = redis.call('PTTL', KEYS[2])
if lockTtl and lockTtl > 0 then
  return {0, tonumber(ARGV[1]) + 1, lockTtl}
end
local consume = tonumber(ARGV[4])
local count = 0
local ttl = redis.call('PTTL', KEYS[1])
if consume == 1 then
  count = redis.call('INCR', KEYS[1])
  if count == 1 or ttl < 0 then
    redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
    ttl = tonumber(ARGV[2])
  end
else
  local existing = redis.call('GET', KEYS[1])
  count = tonumber(existing) or 0
  if ttl < 0 then
    ttl = tonumber(ARGV[2])
  end
end
if count > tonumber(ARGV[1]) then
  local lockMs = tonumber(ARGV[3])
  if lockMs <= 0 then lockMs = ttl end
  redis.call('SET', KEYS[2], '1', 'PX', lockMs)
  return {0, count, lockMs}
end
return {1, count, ttl}
`;

function pruneMemoryBuckets(store: Map<string, MemoryBucket>, nowMs: number): void {
  if (store.size < MAX_MEMORY_BUCKETS) return;
  let removed = 0;
  for (const [k, b] of store.entries()) {
    if (b.windowEndsAtMs <= nowMs && b.blockedUntilMs <= nowMs) {
      store.delete(k);
      removed++;
      if (removed >= 1500) break;
    }
  }
  while (store.size >= MAX_MEMORY_BUCKETS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

function checkMemoryRateLimit(
  scope: RateLimitScope,
  key: string,
  policy: RateLimitPolicy,
  consume: boolean,
  nowMs: number,
): RateLimitResult {
  const store = getBucketStore(scope);
  pruneMemoryBuckets(store, nowMs);
  let bucket = store.get(key);

  if (bucket && bucket.blockedUntilMs > nowMs) {
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.blockedUntilMs - nowMs) / 1000));
    return {
      allowed: false,
      limit: policy.maxRequests,
      remaining: 0,
      resetAtMs: bucket.blockedUntilMs,
      retryAfterSeconds,
      backend: "memory",
    };
  }

  if (!bucket || bucket.windowEndsAtMs <= nowMs) {
    bucket = {
      count: 0,
      windowEndsAtMs: nowMs + policy.windowMs,
      blockedUntilMs: 0,
    };
    store.set(key, bucket);
  }

  if (consume) {
    bucket.count += 1;
  }

  if (bucket.count > policy.maxRequests) {
    const lockoutEndsAt = policy.lockoutMs ? nowMs + policy.lockoutMs : bucket.windowEndsAtMs;
    bucket.blockedUntilMs = Math.max(bucket.blockedUntilMs, lockoutEndsAt);
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.blockedUntilMs - nowMs) / 1000));
    return {
      allowed: false,
      limit: policy.maxRequests,
      remaining: 0,
      resetAtMs: bucket.blockedUntilMs,
      retryAfterSeconds,
      backend: "memory",
    };
  }

  return {
    allowed: true,
    limit: policy.maxRequests,
    remaining: Math.max(0, policy.maxRequests - bucket.count),
    resetAtMs: bucket.windowEndsAtMs,
    retryAfterSeconds: 0,
    backend: "memory",
  };
}

/**
 * Checks (and optionally consumes 1 token from) a rate limit bucket.
 * Uses Upstash Redis atomic Lua EVAL (with pipeline fallback) when configured,
 * falling back transparently to bounded L1 memory.
 */
export async function checkRateLimit(
  scope: RateLimitScope,
  subject: string,
  options?: {
    consume?: boolean;
    nowMs?: number;
    overridePolicy?: Partial<Pick<RateLimitPolicy, "maxRequests" | "windowMs" | "lockoutMs">>;
  },
): Promise<RateLimitResult> {
  const base = RATE_LIMIT_POLICIES[scope];
  const policy: RateLimitPolicy = {
    ...base,
    ...(options?.overridePolicy ?? {}),
  };
  const consume = options?.consume ?? true;
  const nowMs = options?.nowMs ?? Date.now();
  const key = buildCompositeKey(scope, subject);
  const lockKey = `${key}:lock`;

  const upstash = resolveUpstashConfig();
  if (upstash) {
    // 1. Prefer single round-trip atomic Lua EVAL
    const evalPipe = await upstashPipeline(upstash, [
      [
        "EVAL",
        ATOMIC_RATE_LIMIT_LUA,
        2,
        key,
        lockKey,
        policy.maxRequests,
        policy.windowMs,
        policy.lockoutMs ?? 0,
        consume ? 1 : 0,
      ],
    ]);
    const evalRaw = evalPipe?.[0]?.result;
    if (Array.isArray(evalRaw) && evalRaw.length === 3) {
      const allowedFlag = Number(evalRaw[0]) === 1;
      const count = Number(evalRaw[1] ?? 0);
      const ttlMs = Math.max(1000, Number(evalRaw[2] ?? policy.windowMs));
      if (!allowedFlag) {
        return {
          allowed: false,
          limit: policy.maxRequests,
          remaining: 0,
          resetAtMs: nowMs + ttlMs,
          retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
          backend: "upstash",
        };
      }
      return {
        allowed: true,
        limit: policy.maxRequests,
        remaining: Math.max(0, policy.maxRequests - count),
        resetAtMs: nowMs + ttlMs,
        retryAfterSeconds: 0,
        backend: "upstash",
      };
    }

    // 2. Fallback to standard Redis pipeline if EVAL is unsupported by a proxy/mock
    const commands: Array<Array<string | number>> = consume
      ? [["PTTL", lockKey], ["INCR", key], ["PTTL", key]]
      : [["PTTL", lockKey], ["GET", key], ["PTTL", key]];
    const pipe = await upstashPipeline(upstash, commands);
    if (pipe && pipe.length === 3) {
      const lockPttl = Number(pipe[0]?.result ?? -2);
      if (Number.isFinite(lockPttl) && lockPttl > 0) {
        return {
          allowed: false,
          limit: policy.maxRequests,
          remaining: 0,
          resetAtMs: nowMs + lockPttl,
          retryAfterSeconds: Math.max(1, Math.ceil(lockPttl / 1000)),
          backend: "upstash",
        };
      }

      const count = Number(pipe[1]?.result ?? 0);
      let pttl = Number(pipe[2]?.result ?? -1);
      if (consume && (count === 1 || pttl < 0)) {
        pttl = policy.windowMs;
        void upstashPipeline(upstash, [["PEXPIRE", key, policy.windowMs]]);
      } else if (pttl < 0) {
        pttl = policy.windowMs;
      }

      if (count > policy.maxRequests) {
        const lockDuration = policy.lockoutMs ?? pttl;
        void upstashPipeline(upstash, [["SET", lockKey, "1", "PX", lockDuration]]);
        return {
          allowed: false,
          limit: policy.maxRequests,
          remaining: 0,
          resetAtMs: nowMs + lockDuration,
          retryAfterSeconds: Math.max(1, Math.ceil(lockDuration / 1000)),
          backend: "upstash",
        };
      }

      return {
        allowed: true,
        limit: policy.maxRequests,
        remaining: Math.max(0, policy.maxRequests - count),
        resetAtMs: nowMs + pttl,
        retryAfterSeconds: 0,
        backend: "upstash",
      };
    }
  }

  return checkMemoryRateLimit(scope, key, policy, consume, nowMs);
}

/**
 * Records a security violation strike against an IP address so repeated abusive/suspicious
 * requests automatically receive stricter rate limits and longer cooldown windows.
 */
export async function recordSuspiciousIpStrike(
  ip: string,
  nowMs = Date.now(),
  weight = 1,
): Promise<{ strikes: number; isSuspicious: boolean }> {
  const cleanIp = ip.trim();
  const delta = Math.max(1, Math.floor(weight));
  if (!cleanIp || cleanIp === "unknown") {
    return { strikes: 0, isSuspicious: false };
  }

  const strikeKey = buildIpStrikeKey(cleanIp);
  const upstash = resolveUpstashConfig();
  if (upstash) {
    const pipe = await upstashPipeline(upstash, [
      ["INCRBY", strikeKey, delta],
      ["PEXPIRE", strikeKey, IP_STRIKE_WINDOW_MS],
    ]);
    const strikes = Number(pipe?.[0]?.result ?? 0);
    if (Number.isFinite(strikes) && strikes > 0) {
      return { strikes, isSuspicious: strikes >= 2 };
    }
  }

  const existing = ipStrikeBuckets.get(strikeKey);
  if (!existing || existing.expiresAtMs <= nowMs) {
    ipStrikeBuckets.set(strikeKey, { strikes: delta, expiresAtMs: nowMs + IP_STRIKE_WINDOW_MS });
    return { strikes: delta, isSuspicious: delta >= 2 };
  }
  existing.strikes += delta;
  existing.expiresAtMs = nowMs + IP_STRIKE_WINDOW_MS;
  return { strikes: existing.strikes, isSuspicious: existing.strikes >= 2 };
}

/**
 * Reads the current suspicion tier for an IP address to tighten limits on repeat offenders.
 */
export async function getSuspiciousIpTier(
  ip: string,
  nowMs = Date.now(),
): Promise<{
  strikes: number;
  isSuspicious: boolean;
  limitScale: number;
  lockoutMultiplier: number;
}> {
  const cleanIp = ip.trim();
  if (!cleanIp || cleanIp === "unknown") {
    return { strikes: 0, isSuspicious: false, limitScale: 1, lockoutMultiplier: 1 };
  }

  const strikeKey = buildIpStrikeKey(cleanIp);
  let strikes = 0;

  const upstash = resolveUpstashConfig();
  if (upstash) {
    const pipe = await upstashPipeline(upstash, [["GET", strikeKey]]);
    const raw = Number(pipe?.[0]?.result ?? 0);
    if (Number.isFinite(raw) && raw > 0) {
      strikes = raw;
    }
  } else {
    const existing = ipStrikeBuckets.get(strikeKey);
    if (existing && existing.expiresAtMs > nowMs) {
      strikes = existing.strikes;
    }
  }

  if (strikes >= 3) {
    return { strikes, isSuspicious: true, limitScale: 0.5, lockoutMultiplier: 4 };
  }
  if (strikes >= 2) {
    return { strikes, isSuspicious: true, limitScale: 0.5, lockoutMultiplier: 2 };
  }
  return { strikes, isSuspicious: false, limitScale: 1, lockoutMultiplier: 1 };
}

/**
 * Checks an IP-scoped rate limit with automatic stricter limits for repeated suspicious IPs.
 * When a request exceeds the limit, a strike is recorded so subsequent bursts face halved
 * thresholds and progressively longer lockouts (up to 1 hour).
 */
export async function checkAdaptiveIpRateLimit(
  scope: RateLimitScope,
  ip: string,
  options?: {
    consume?: boolean;
    nowMs?: number;
  },
): Promise<RateLimitResult & { strikes: number }> {
  const nowMs = options?.nowMs ?? Date.now();
  const base = RATE_LIMIT_POLICIES[scope];
  const tier = await getSuspiciousIpTier(ip, nowMs);

  const effectiveMax = tier.isSuspicious
    ? Math.max(2, Math.floor(base.maxRequests * tier.limitScale))
    : base.maxRequests;
  const baseLockout = base.lockoutMs ?? base.windowMs;
  const effectiveLockout = Math.min(
    MAX_LOCKOUT_ESCALATION_MS,
    baseLockout * tier.lockoutMultiplier,
  );

  const res = await checkRateLimit(scope, ip, {
    ...(options?.consume !== undefined ? { consume: options.consume } : {}),
    nowMs,
    overridePolicy: {
      maxRequests: effectiveMax,
      lockoutMs: effectiveLockout,
    },
  });

  if (!res.allowed) {
    const updated = await recordSuspiciousIpStrike(ip, nowMs);
    return {
      ...res,
      suspicious: updated.isSuspicious || tier.isSuspicious,
      strikes: updated.strikes,
    };
  }

  return {
    ...res,
    suspicious: tier.isSuspicious,
    strikes: tier.strikes,
  };
}

/**
 * Resets a rate-limit / brute-force lockout bucket (e.g. after a legitimate successful login).
 */
export async function resetRateLimit(scope: RateLimitScope, subject: string): Promise<void> {
  const key = buildCompositeKey(scope, subject);
  const lockKey = `${key}:lock`;
  getBucketStore(scope).delete(key);

  const upstash = resolveUpstashConfig();
  if (upstash) {
    await upstashPipeline(upstash, [["DEL", key, lockKey]]).catch(() => {});
  }
}

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6_RE = /^[0-9a-fA-F:]{2,45}$/;

/**
 * Strictly validates and normalizes an IPv4 or IPv6 address (stripping brackets/ports).
 * Rejects malformed, non-IP, or injected header strings.
 */
export function parseValidIpAddress(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim();
  if (!cleaned || cleaned.length > 64) return null;

  // Handle "[2001:db8::1]:443"
  if (cleaned.startsWith("[")) {
    const closeIdx = cleaned.indexOf("]");
    if (closeIdx > 1) {
      cleaned = cleaned.slice(1, closeIdx);
    }
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(cleaned)) {
    // Handle "198.51.100.42:54321"
    cleaned = cleaned.slice(0, cleaned.lastIndexOf(":"));
  }

  // Strip IPv6 zone index if present (e.g., fe80::1%eth0)
  const zoneIdx = cleaned.indexOf("%");
  if (zoneIdx > 0) {
    cleaned = cleaned.slice(0, zoneIdx);
  }

  // Normalize IPv4-mapped IPv6 addresses (::ffff:198.51.100.42 -> 198.51.100.42)
  if (cleaned.toLowerCase().startsWith("::ffff:")) {
    const v4Part = cleaned.slice(7);
    if (IPV4_RE.test(v4Part)) return v4Part;
  }

  if (IPV4_RE.test(cleaned)) return cleaned;
  if (cleaned.includes(":") && IPV6_RE.test(cleaned) && cleaned.split(":").length >= 3) {
    return cleaned.toLowerCase();
  }
  return null;
}

/**
 * Extracts a trusted, validated client IP address for Vercel & Cloudflare deployments.
 * SECURITY: Never trusts spoofable leftmost `X-Forwarded-For` hops injected by clients.
 * Precedence:
 *   1. `x-vercel-forwarded-for` (authoritative Vercel Edge header; rightmost valid IP)
 *   2. `cf-connecting-ip` (authoritative Cloudflare Edge header)
 *   3. `x-real-ip` (single validated edge IP when no Vercel/Cloudflare header exists)
 *   4. `x-forwarded-for` (rightmost hop)
 */
function detectHostingPlatform(env: Record<string, string | undefined>): "vercel" | "cloudflare" | "generic" {
  if (env["VERCEL"] || env["VERCEL_ENV"] || env["VERCEL_REGION"]) {
    return "vercel";
  }
  if (
    (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") ||
    env["CF_PAGES"] ||
    env["CF_WORKERS"]
  ) {
    return "cloudflare";
  }
  return "generic";
}

export function getClientIpAddress(
  request?: Request | null,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!request) return "unknown";

  const platform = detectHostingPlatform(env);

  if (platform === "vercel") {
    const vercelForwarded = request.headers.get("x-vercel-forwarded-for");
    if (vercelForwarded) {
      const hops = vercelForwarded
        .split(",")
        .map((s) => parseValidIpAddress(s))
        .filter((ip): ip is string => Boolean(ip));
      if (hops.length > 0) {
        return hops[hops.length - 1]!;
      }
    }
    return "unknown";
  }

  if (platform === "cloudflare") {
    const cfIp = parseValidIpAddress(request.headers.get("cf-connecting-ip"));
    return cfIp ?? "unknown";
  }

  // Generic reverse-proxy/local Node fallback: ignore Vercel/Cloudflare-only spoofable headers
  const realIp = parseValidIpAddress(request.headers.get("x-real-ip"));
  if (realIp) return realIp;

  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded
      .split(",")
      .map((s) => parseValidIpAddress(s))
      .filter((ip): ip is string => Boolean(ip));
    if (hops.length > 0) {
      return hops[hops.length - 1]!;
    }
  }

  return "unknown";
}

export function buildRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(result.limit),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(Math.ceil(result.resetAtMs / 1000)),
  };
  if (!result.allowed) {
    headers["Retry-After"] = String(Math.max(1, result.retryAfterSeconds));
  }
  return headers;
}

/**
 * Builds a standardized HTTP 429 Too Many Requests JSON response with Retry-After header.
 */
export function buildRateLimitedResponse(
  result: RateLimitResult,
  extraHeaders?: Record<string, string>,
  message = "Too many requests. Please wait before trying again.",
  code: "RATE_LIMITED" | "ACCOUNT_LOCKED" = "RATE_LIMITED",
): Response {
  const retryAfter = Math.max(1, result.retryAfterSeconds);
  return new Response(
    JSON.stringify({
      ok: false,
      error: message,
      code,
      retryAfterSeconds: retryAfter,
      remainingSeconds: retryAfter,
      lockedUntil: new Date(result.resetAtMs).toISOString(),
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "private, no-store, no-cache, must-revalidate",
        "CDN-Cache-Control": "no-store",
        Pragma: "no-cache",
        "X-Content-Type-Options": "nosniff",
        ...buildRateLimitHeaders(result),
        ...(extraHeaders ?? {}),
      },
    },
  );
}

/**
 * Enforces a rate limit inside TanStack Start Server Functions, throwing a structured error
 * that `src/server.ts` maps to HTTP 429 with Retry-After header.
 */
export class RateLimitExceededError extends Error {
  readonly retryAfterSeconds: number;
  readonly limit: number;
  readonly resetAtMs: number;

  constructor(result: RateLimitResult, message = "Too many requests. Please wait before trying again.") {
    super(message);
    this.name = "RateLimitExceededError";
    this.retryAfterSeconds = Math.max(1, result.retryAfterSeconds);
    this.limit = result.limit;
    this.resetAtMs = result.resetAtMs;
  }
}

export async function assertServerFnRateLimit(
  scope: RateLimitScope,
  subject: string,
  message?: string,
): Promise<void> {
  const res = await checkRateLimit(scope, subject);
  if (!res.allowed) {
    throw new RateLimitExceededError(res, message);
  }
}

/** Test-only helper to clear in-memory rate limit and IP strike buckets between tests. */
export function _resetMemoryRateLimitsForTests(): void {
  memoryBuckets.clear();
  authMemoryBuckets.clear();
  ipStrikeBuckets.clear();
}
