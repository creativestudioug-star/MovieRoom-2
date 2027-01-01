// Production-grade atomic account lockout, progressive cooldowns, suspicious IP detection,
// and unified authentication endpoint protection backed by Supabase RPCs + Upstash Redis.
//
// Design guarantees:
// - Account lockout: max 5 consecutive failed logins -> 15m -> 30m -> 1h temporary lockout.
// - Automatic lockout expiry (never permanently locks accounts for failed logins).
// - Atomic concurrency safety: PostgreSQL SELECT ... FOR UPDATE RPC (primary), Upstash Redis
//   atomic Lua script (distributed fallback), and per-account serialized mutex queue (local/test).
// - Anti-enumeration: identical lockout & error responses for existing and non-existent emails.
// - Zero plaintext password/token logging.

import { getServerEnv } from "./env.server";
import {
  buildRateLimitedResponse,
  checkAdaptiveIpRateLimit,
  checkRateLimit,
  getClientIpAddress,
  hashKeySegment,
  recordSuspiciousIpStrike,
  resolveUpstashConfig,
  upstashPipeline,
  type RateLimitResult,
} from "./rate-limit.server";
import {
  logSecurityEvent,
  maskIdentifierForLog,
  maskIpForLog,
} from "./security-log.server";

export const MAX_CONSECUTIVE_FAILED_LOGINS = 5;
export const GLOBAL_MAX_CONSECUTIVE_FAILED_LOGINS = 25;
export const BASE_LOCKOUT_SECONDS = 15 * 60; // 15 minutes
export const PROGRESSIVE_LOCKOUT_SECONDS = [15 * 60, 30 * 60, 60 * 60] as const; // 15m -> 30m -> 1h
const HISTORY_DECAY_MS = 24 * 60 * 60_000; // Reset progressive lockout escalation after 24h quiet
const IP_SPRAY_WINDOW_MS = 15 * 60_000;
const IP_SPRAY_DISTINCT_ACCOUNTS_THRESHOLD = 4;

export const ACCOUNT_LOCKED_MESSAGE =
  "Too many unsuccessful login attempts. Your account has been temporarily locked for security reasons. Please try again later.";

export const GENERIC_LOGIN_FAILURE_MESSAGE =
  "Invalid email or password. Please check your credentials and try again.";

export type AccountLockoutState = {
  isLocked: boolean;
  newlyLocked: boolean;
  failedAttempts: number;
  lockoutLevel: number;
  lockedUntil: string | null;
  remainingSeconds: number;
  backend: "supabase_rpc" | "upstash" | "memory";
};

export type AccountLockoutAdminRow = {
  emailNormalized: string;
  identifierHint: string;
  userId: string | null;
  failedAttempts: number;
  lockoutLevel: number;
  lockedUntil: string | null;
  lastFailedAt: string | null;
  lastLockedAt: string | null;
  lastIpHint: string;
  isCurrentlyLocked: boolean;
  remainingSeconds: number;
};

type MemoryLockoutRecord = {
  emailNormalized: string;
  userId: string | null;
  failedAttempts: number;
  lockoutLevel: number;
  lockedUntilMs: number | null;
  lastFailedAtMs: number | null;
  lastLockedAtMs: number | null;
  lastIpHint: string;
  lastUserAgent: string;
  updatedAtMs: number;
};

type IpSprayEntry = {
  accounts: Set<string>;
  windowEndsAtMs: number;
  flaggedSuspicious: boolean;
};

const MAX_MEMORY_LOCKOUT_RECORDS = 10_000;
const globalAuthSec = globalThis as unknown as {
  __msAccountLockouts?: Map<string, MemoryLockoutRecord>;
  __msAccountLocks?: Map<string, Promise<unknown>>;
  __msIpSprayTracker?: Map<string, IpSprayEntry>;
};

const memoryLockouts: Map<string, MemoryLockoutRecord> = (globalAuthSec.__msAccountLockouts ??=
  new Map());
const accountMutexQueue: Map<string, Promise<unknown>> = (globalAuthSec.__msAccountLocks ??=
  new Map());
const ipSprayTracker: Map<string, IpSprayEntry> = (globalAuthSec.__msIpSprayTracker ??= new Map());

/**
 * Normalizes an email address deterministically before tracking attempts so case variations,
 * Unicode homoglyph compatibility forms, or leading/trailing whitespace cannot bypass lockouts.
 */
export function normalizeEmailForSecurity(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .normalize("NFKC")
    // Strip zero-width invisible characters that could bypass naive matching
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .toLowerCase();
}

export function resolveMaxFailedLoginAttempts(): number {
  return MAX_CONSECUTIVE_FAILED_LOGINS;
}

export function resolveBaseLockoutSeconds(): number {
  return BASE_LOCKOUT_SECONDS;
}

export function computeProgressiveLockoutSeconds(
  lockoutLevel: number,
  baseSeconds = resolveBaseLockoutSeconds(),
): number {
  if (lockoutLevel <= 1) return baseSeconds;
  if (lockoutLevel === 2) return baseSeconds * 2;
  return baseSeconds * 4;
}

/**
 * Formats remaining lockout duration cleanly for UI display (e.g., "15 minutes", "14m 32s", "45 seconds").
 */
export function formatLockoutRemainingTime(seconds: number): string {
  const clamped = Math.max(1, Math.ceil(seconds));
  if (clamped < 60) {
    return `${clamped} ${clamped === 1 ? "second" : "seconds"}`;
  }
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  if (secs === 0) {
    return `${mins} ${mins === 1 ? "minute" : "minutes"}`;
  }
  return `${mins}m ${secs}s`;
}

/**
 * Serializes concurrent operations on the same normalized email within the Node process so
 * parallel Promise.all bursts never race when running on the in-memory fallback.
 */
async function withAccountMutex<T>(emailNormalized: string, work: () => Promise<T>): Promise<T> {
  const prev = accountMutexQueue.get(emailNormalized) ?? Promise.resolve();
  let release!: () => void;
  const nextGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => {}).then(() => nextGate);
  accountMutexQueue.set(emailNormalized, chained);

  await prev.catch(() => {});
  try {
    return await work();
  } finally {
    release();
    if (accountMutexQueue.get(emailNormalized) === chained) {
      accountMutexQueue.delete(emailNormalized);
    }
  }
}

function buildRedisLockoutKey(lockoutKey: string): string {
  return `ms:lockout:v1:${hashKeySegment(lockoutKey)}`;
}

function buildAccountIpLockoutKey(emailNormalized: string, rawIp?: string | null): string | null {
  const cleanIp = (rawIp ?? "").trim();
  if (!cleanIp || cleanIp === "unknown") return null;
  return `${emailNormalized}|ip:${hashKeySegment(cleanIp)}`;
}

function stripIpScopeFromKey(lockoutKey: string): string {
  const idx = lockoutKey.indexOf("|ip:");
  return idx >= 0 ? lockoutKey.slice(0, idx) : lockoutKey;
}

/**
 * Atomic Lua script for progressive account lockouts on Upstash Redis (used as a distributed
 * fallback across Vercel instances if the Supabase SQL RPC migration has not yet been applied).
 * KEYS[1] = hash key
 * ARGV[1] = nowMs, ARGV[2] = maxAttempts, ARGV[3] = baseLockoutMs, ARGV[4] = historyDecayMs
 * Returns: { isLocked(0|1), newlyLocked(0|1), attempts, level, lockedUntilMs }
 */
const ATOMIC_REDIS_RECORD_FAILURE_LUA = `
local nowMs = tonumber(ARGV[1])
local maxAttempts = tonumber(ARGV[2])
local baseLockMs = tonumber(ARGV[3])
local decayMs = tonumber(ARGV[4])

local attempts = tonumber(redis.call('HGET', KEYS[1], 'attempts')) or 0
local level = tonumber(redis.call('HGET', KEYS[1], 'level')) or 0
local lockedUntil = tonumber(redis.call('HGET', KEYS[1], 'lockedUntil')) or 0
local lastFailed = tonumber(redis.call('HGET', KEYS[1], 'lastFailed')) or 0

if lockedUntil > nowMs then
  redis.call('HSET', KEYS[1], 'lastFailed', nowMs)
  redis.call('PEXPIRE', KEYS[1], decayMs)
  return {1, 0, attempts, level, lockedUntil}
end

if lastFailed > 0 and (nowMs - lastFailed) > decayMs then
  attempts = 0
  level = 0
elseif lockedUntil > 0 and lockedUntil <= nowMs then
  attempts = 0
end

attempts = attempts + 1
local newlyLocked = 0
local newLockedUntil = 0

if attempts >= maxAttempts then
  level = math.min(level + 1, 3)
  local duration = baseLockMs
  if level == 2 then
    duration = baseLockMs * 2
  elseif level >= 3 then
    duration = baseLockMs * 4
  end
  newLockedUntil = nowMs + duration
  newlyLocked = 1
end

redis.call('HSET', KEYS[1],
  'attempts', attempts,
  'level', level,
  'lockedUntil', newLockedUntil,
  'lastFailed', nowMs
)
redis.call('PEXPIRE', KEYS[1], decayMs)

local isLocked = 0
if newLockedUntil > nowMs then isLocked = 1 end
return {isLocked, newlyLocked, attempts, level, newLockedUntil}
`;

function pruneMemoryLockouts(nowMs: number): void {
  if (memoryLockouts.size < MAX_MEMORY_LOCKOUT_RECORDS) return;
  for (const [k, rec] of memoryLockouts.entries()) {
    if (
      (!rec.lockedUntilMs || rec.lockedUntilMs <= nowMs) &&
      nowMs - rec.updatedAtMs > HISTORY_DECAY_MS
    ) {
      memoryLockouts.delete(k);
    }
  }
}

const AUTH_SECURITY_RPC_TIMEOUT_MS = 2_000;
const AUTH_SECURITY_META_TIMEOUT_MS = 1_500;

async function raceWithTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function trySupabaseRpc<T>(
  fnName: "check_account_lockout" | "record_failed_login_attempt" | "reset_account_lockout",
  args: Record<string, unknown>,
): Promise<{ ok: true; data: T } | { ok: false }> {
  // In unit tests without a live DB mock for lockout RPCs, skip network calls unless explicitly enabled
  if (process.env["VITEST"] && process.env["AUTH_SECURITY_ENABLE_DB_IN_TESTS"] !== "1") {
    return { ok: false };
  }
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rpcFn = (supabaseAdmin as any)?.rpc;
    if (typeof rpcFn !== "function") return { ok: false };
    const raced = await raceWithTimeout(
      Promise.resolve(rpcFn.call(supabaseAdmin, fnName, args)) as Promise<{
        data?: unknown;
        error?: { message?: string } | null;
      }>,
      AUTH_SECURITY_RPC_TIMEOUT_MS,
    );
    if (raced.timedOut || raced.value.error) return { ok: false };
    return { ok: true, data: raced.value.data as T };
  } catch {
    return { ok: false };
  }
}

async function checkLockoutByKey(
  lockoutKey: string,
  nowMs: number,
): Promise<AccountLockoutState> {
  // 1. Primary: Atomic Supabase PostgreSQL RPC
  const rpc = await trySupabaseRpc<
    Array<{
      is_locked: boolean;
      failed_attempts: number;
      lockout_level: number;
      locked_until: string | null;
      remaining_seconds: number;
    }>
  >("check_account_lockout", {
    p_email: lockoutKey,
    p_now: new Date(nowMs).toISOString(),
  });
  if (rpc.ok) {
    const row = Array.isArray(rpc.data) ? rpc.data[0] : undefined;
    if (row) {
      return {
        isLocked: Boolean(row.is_locked),
        newlyLocked: false,
        failedAttempts: Number(row.failed_attempts ?? 0),
        lockoutLevel: Number(row.lockout_level ?? 0),
        lockedUntil: row.locked_until ?? null,
        remainingSeconds: Math.max(0, Number(row.remaining_seconds ?? 0)),
        backend: "supabase_rpc",
      };
    }
  }

  // 2. Distributed Fallback: Upstash Redis
  const upstash = resolveUpstashConfig();
  if (upstash) {
    const key = buildRedisLockoutKey(lockoutKey);
    const pipe = await upstashPipeline(upstash, [
      ["HMGET", key, "attempts", "level", "lockedUntil", "lastFailed"],
    ]);
    const vals = pipe?.[0]?.result;
    if (Array.isArray(vals)) {
      const attempts = Number(vals[0] ?? 0) || 0;
      const level = Number(vals[1] ?? 0) || 0;
      const lockedUntilMs = Number(vals[2] ?? 0) || 0;
      const lastFailedMs = Number(vals[3] ?? 0) || 0;
      if (lockedUntilMs > nowMs) {
        return {
          isLocked: true,
          newlyLocked: false,
          failedAttempts: attempts,
          lockoutLevel: level,
          lockedUntil: new Date(lockedUntilMs).toISOString(),
          remainingSeconds: Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000)),
          backend: "upstash",
        };
      }
      const decayed = lastFailedMs > 0 && nowMs - lastFailedMs > HISTORY_DECAY_MS;
      return {
        isLocked: false,
        newlyLocked: false,
        failedAttempts: decayed || lockedUntilMs > 0 ? 0 : attempts,
        lockoutLevel: decayed ? 0 : level,
        lockedUntil: null,
        remainingSeconds: 0,
        backend: "upstash",
      };
    }
  }

  // 3. In-memory serialized fallback
  return withAccountMutex(lockoutKey, async () => {
    const rec = memoryLockouts.get(lockoutKey);
    if (!rec) {
      return {
        isLocked: false,
        newlyLocked: false,
        failedAttempts: 0,
        lockoutLevel: 0,
        lockedUntil: null,
        remainingSeconds: 0,
        backend: "memory",
      };
    }
    if (rec.lockedUntilMs && rec.lockedUntilMs > nowMs) {
      return {
        isLocked: true,
        newlyLocked: false,
        failedAttempts: rec.failedAttempts,
        lockoutLevel: rec.lockoutLevel,
        lockedUntil: new Date(rec.lockedUntilMs).toISOString(),
        remainingSeconds: Math.max(1, Math.ceil((rec.lockedUntilMs - nowMs) / 1000)),
        backend: "memory",
      };
    }
    const decayed = rec.lastFailedAtMs !== null && nowMs - rec.lastFailedAtMs > HISTORY_DECAY_MS;
    return {
      isLocked: false,
      newlyLocked: false,
      failedAttempts: decayed || rec.lockedUntilMs !== null ? 0 : rec.failedAttempts,
      lockoutLevel: decayed ? 0 : rec.lockoutLevel,
      lockedUntil: null,
      remainingSeconds: 0,
      backend: "memory",
    };
  });
}

/**
 * Checks whether an account (normalized email + optional client IP) is currently under an active
 * temporary lockout. Enforces both per-(account, IP) lockouts and the slower global account cap.
 * Automatically treats expired lockouts as unlocked (never permanent).
 */
export async function checkAccountLockout(params: {
  email: string;
  ip?: string | null;
  nowMs?: number;
}): Promise<AccountLockoutState> {
  const emailNormalized = normalizeEmailForSecurity(params.email);
  const nowMs = params.nowMs ?? Date.now();
  if (!emailNormalized) {
    return {
      isLocked: false,
      newlyLocked: false,
      failedAttempts: 0,
      lockoutLevel: 0,
      lockedUntil: null,
      remainingSeconds: 0,
      backend: "memory",
    };
  }

  const ipScopedKey = buildAccountIpLockoutKey(emailNormalized, params.ip);
  if (!ipScopedKey) {
    return checkLockoutByKey(emailNormalized, nowMs);
  }

  const [globalState, scopedState] = await Promise.all([
    checkLockoutByKey(emailNormalized, nowMs),
    checkLockoutByKey(ipScopedKey, nowMs),
  ]);

  if (globalState.isLocked && scopedState.isLocked) {
    return scopedState.remainingSeconds >= globalState.remainingSeconds ? scopedState : globalState;
  }
  if (globalState.isLocked) return globalState;
  if (scopedState.isLocked) return scopedState;
  return scopedState;
}

async function recordFailedAttemptByKey(params: {
  lockoutKey: string;
  userId?: string | null;
  ipHint: string;
  userAgent: string;
  nowMs: number;
  maxAttempts: number;
  baseLockoutSeconds: number;
}): Promise<AccountLockoutState> {
  const { lockoutKey, userId, ipHint, userAgent, nowMs, maxAttempts, baseLockoutSeconds } = params;
  let state: AccountLockoutState | null = null;

  // 1. Primary: Atomic Supabase PostgreSQL row-locked RPC
  const rpc = await trySupabaseRpc<
    Array<{
      is_locked: boolean;
      newly_locked: boolean;
      failed_attempts: number;
      lockout_level: number;
      locked_until: string | null;
      remaining_seconds: number;
    }>
  >("record_failed_login_attempt", {
    p_email: lockoutKey,
    p_user_id: userId ?? null,
    p_ip_hint: ipHint,
    p_user_agent: userAgent,
    p_now: new Date(nowMs).toISOString(),
    p_max_attempts: maxAttempts,
    p_base_lockout_seconds: baseLockoutSeconds,
  });

  if (rpc.ok) {
    const row = Array.isArray(rpc.data) ? rpc.data[0] : undefined;
    if (row) {
      state = {
        isLocked: Boolean(row.is_locked),
        newlyLocked: Boolean(row.newly_locked),
        failedAttempts: Number(row.failed_attempts ?? 0),
        lockoutLevel: Number(row.lockout_level ?? 0),
        lockedUntil: row.locked_until ?? null,
        remainingSeconds: Math.max(0, Number(row.remaining_seconds ?? 0)),
        backend: "supabase_rpc",
      };
    }
  }

  // 2. Distributed Fallback: Atomic Upstash Redis Lua script
  if (!state) {
    const upstash = resolveUpstashConfig();
    if (upstash) {
      const key = buildRedisLockoutKey(lockoutKey);
      const evalPipe = await upstashPipeline(upstash, [
        [
          "EVAL",
          ATOMIC_REDIS_RECORD_FAILURE_LUA,
          1,
          key,
          nowMs,
          maxAttempts,
          baseLockoutSeconds * 1000,
          HISTORY_DECAY_MS,
        ],
      ]);
      const raw = evalPipe?.[0]?.result;
      if (Array.isArray(raw) && raw.length === 5) {
        const isLocked = Number(raw[0]) === 1;
        const newlyLocked = Number(raw[1]) === 1;
        const failedAttempts = Number(raw[2] ?? 0);
        const lockoutLevel = Number(raw[3] ?? 0);
        const lockedUntilMs = Number(raw[4] ?? 0);
        state = {
          isLocked,
          newlyLocked,
          failedAttempts,
          lockoutLevel,
          lockedUntil: lockedUntilMs > 0 ? new Date(lockedUntilMs).toISOString() : null,
          remainingSeconds:
            isLocked && lockedUntilMs > nowMs
              ? Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000))
              : 0,
          backend: "upstash",
        };
      }
    }
  }

  // 3. Atomic in-memory serialized mutex fallback
  if (!state) {
    state = await withAccountMutex(lockoutKey, async () => {
      pruneMemoryLockouts(nowMs);
      let rec = memoryLockouts.get(lockoutKey);
      if (!rec) {
        rec = {
          emailNormalized: lockoutKey,
          userId: userId ?? null,
          failedAttempts: 0,
          lockoutLevel: 0,
          lockedUntilMs: null,
          lastFailedAtMs: null,
          lastLockedAtMs: null,
          lastIpHint: ipHint,
          lastUserAgent: userAgent,
          updatedAtMs: nowMs,
        };
        memoryLockouts.set(lockoutKey, rec);
      }

      if (rec.lockedUntilMs && rec.lockedUntilMs > nowMs) {
        rec.userId = userId ?? rec.userId;
        rec.lastFailedAtMs = nowMs;
        rec.lastIpHint = ipHint;
        rec.lastUserAgent = userAgent;
        rec.updatedAtMs = nowMs;
        return {
          isLocked: true,
          newlyLocked: false,
          failedAttempts: rec.failedAttempts,
          lockoutLevel: rec.lockoutLevel,
          lockedUntil: new Date(rec.lockedUntilMs).toISOString(),
          remainingSeconds: Math.max(1, Math.ceil((rec.lockedUntilMs - nowMs) / 1000)),
          backend: "memory" as const,
        };
      }

      if (rec.lastFailedAtMs !== null && nowMs - rec.lastFailedAtMs > HISTORY_DECAY_MS) {
        rec.failedAttempts = 0;
        rec.lockoutLevel = 0;
        rec.lockedUntilMs = null;
      } else if (rec.lockedUntilMs !== null && rec.lockedUntilMs <= nowMs) {
        rec.failedAttempts = 0;
        rec.lockedUntilMs = null;
      }

      rec.failedAttempts += 1;
      let newlyLocked = false;
      if (rec.failedAttempts >= maxAttempts) {
        rec.lockoutLevel = Math.min(rec.lockoutLevel + 1, 3);
        const durationSeconds = computeProgressiveLockoutSeconds(
          rec.lockoutLevel,
          baseLockoutSeconds,
        );
        rec.lockedUntilMs = nowMs + durationSeconds * 1000;
        rec.lastLockedAtMs = nowMs;
        newlyLocked = true;
      }

      rec.userId = userId ?? rec.userId;
      rec.lastFailedAtMs = nowMs;
      rec.lastIpHint = ipHint;
      rec.lastUserAgent = userAgent;
      rec.updatedAtMs = nowMs;

      const isLocked = Boolean(rec.lockedUntilMs && rec.lockedUntilMs > nowMs);
      return {
        isLocked,
        newlyLocked,
        failedAttempts: rec.failedAttempts,
        lockoutLevel: rec.lockoutLevel,
        lockedUntil: rec.lockedUntilMs ? new Date(rec.lockedUntilMs).toISOString() : null,
        remainingSeconds:
          isLocked && rec.lockedUntilMs
            ? Math.max(1, Math.ceil((rec.lockedUntilMs - nowMs) / 1000))
            : 0,
        backend: "memory" as const,
      };
    });
  } else {
    memoryLockouts.set(lockoutKey, {
      emailNormalized: lockoutKey,
      userId: userId ?? null,
      failedAttempts: state.failedAttempts,
      lockoutLevel: state.lockoutLevel,
      lockedUntilMs: state.lockedUntil ? Date.parse(state.lockedUntil) : null,
      lastFailedAtMs: nowMs,
      lastLockedAtMs: state.newlyLocked
        ? nowMs
        : (memoryLockouts.get(lockoutKey)?.lastLockedAtMs ?? null),
      lastIpHint: ipHint,
      lastUserAgent: userAgent,
      updatedAtMs: nowMs,
    });
  }

  return state;
}

/**
 * Atomically records a consecutive failed login attempt.
 * Locks per (account + IP) after 5 consecutive failures so one attacker IP cannot lock out the
 * legitimate user, while also enforcing a slower global per-account cap (25 failures) to stop
 * distributed brute-force attacks.
 */
export async function recordFailedLoginAttempt(params: {
  email: string;
  userId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  request?: Request | null;
  isAdminAccount?: boolean;
  reason?: string;
  nowMs?: number;
}): Promise<AccountLockoutState> {
  const emailNormalized = normalizeEmailForSecurity(params.email);
  const nowMs = params.nowMs ?? Date.now();
  const maxAttempts = resolveMaxFailedLoginAttempts();
  const baseLockoutSeconds = resolveBaseLockoutSeconds();
  const rawIp = params.ip ?? (params.request ? getClientIpAddress(params.request) : "unknown");
  const ipHint = maskIpForLog(rawIp);
  const userAgent = (params.userAgent ?? params.request?.headers.get("user-agent") ?? "").slice(
    0,
    200,
  );

  if (!emailNormalized) {
    return {
      isLocked: false,
      newlyLocked: false,
      failedAttempts: 0,
      lockoutLevel: 0,
      lockedUntil: null,
      remainingSeconds: 0,
      backend: "memory",
    };
  }

  // Track multi-account spray from this IP to catch credential stuffing early
  const spray = await trackIpAccountAttempt(rawIp, emailNormalized, nowMs);
  if (spray.newlyFlaggedSuspicious) {
    logSecurityEvent({
      event: "auth.suspicious_ip",
      severity: "high",
      request: params.request ?? null,
      ipOverride: rawIp,
      identifier: emailNormalized,
      statusCode: 429,
      reason: "multiple_accounts_targeted_from_single_ip",
      details: {
        distinctAccounts: spray.distinctAccounts,
      },
    });
  }

  const ipScopedKey = buildAccountIpLockoutKey(emailNormalized, rawIp);
  let state: AccountLockoutState;
  let lockoutScope: "ip_and_account" | "global_account" = "global_account";

  if (ipScopedKey) {
    const [scopedState, globalState] = await Promise.all([
      recordFailedAttemptByKey({
        lockoutKey: ipScopedKey,
        userId: params.userId ?? null,
        ipHint,
        userAgent,
        nowMs,
        maxAttempts,
        baseLockoutSeconds,
      }),
      recordFailedAttemptByKey({
        lockoutKey: emailNormalized,
        userId: params.userId ?? null,
        ipHint,
        userAgent,
        nowMs,
        maxAttempts: GLOBAL_MAX_CONSECUTIVE_FAILED_LOGINS,
        baseLockoutSeconds,
      }),
    ]);

    if (globalState.isLocked && (!scopedState.isLocked || globalState.remainingSeconds > scopedState.remainingSeconds)) {
      state = globalState;
      lockoutScope = "global_account";
    } else {
      state = scopedState;
      lockoutScope = "ip_and_account";
    }
  } else {
    state = await recordFailedAttemptByKey({
      lockoutKey: emailNormalized,
      userId: params.userId ?? null,
      ipHint,
      userAgent,
      nowMs,
      maxAttempts,
      baseLockoutSeconds,
    });
  }

  // Emit structured, redacted security event (elevating severity for admin targets or lockouts)
  const isAdmin = Boolean(params.isAdminAccount);
  const eventType = state.isLocked
    ? isAdmin
      ? "auth.admin_login_lockout"
      : "auth.login_lockout"
    : isAdmin
      ? "auth.admin_login_failed"
      : "auth.login_failed";

  logSecurityEvent({
    event: eventType,
    severity: state.isLocked ? (isAdmin ? "critical" : "high") : isAdmin ? "high" : "warn",
    request: params.request ?? null,
    ipOverride: rawIp,
    userId: params.userId ?? null,
    identifier: emailNormalized,
    statusCode: state.isLocked ? 429 : 401,
    reason: state.isLocked ? "account_temporarily_locked" : (params.reason ?? "invalid_credentials"),
    details: {
      failedAttempts: state.failedAttempts,
      lockoutLevel: state.lockoutLevel,
      lockedUntil: state.lockedUntil,
      remainingSeconds: state.remainingSeconds,
      newlyLocked: state.newlyLocked,
      isAdminTarget: isAdmin,
      lockoutScope,
    },
  });

  if (state.newlyLocked) {
    void recordSuspiciousIpStrike(rawIp, nowMs).catch(() => {});
  }

  return state;
}

async function resetLockoutByKey(lockoutKey: string, userId?: string | null): Promise<void> {
  await trySupabaseRpc("reset_account_lockout", {
    p_email: lockoutKey,
    p_user_id: userId ?? null,
  });

  const upstash = resolveUpstashConfig();
  if (upstash) {
    await upstashPipeline(upstash, [["DEL", buildRedisLockoutKey(lockoutKey)]]).catch(() => {});
  }

  await withAccountMutex(lockoutKey, async () => {
    memoryLockouts.delete(lockoutKey);
  });
}

/**
 * Atomically resets an account's failed-attempt counter and lockout state after a successful login
 * or an explicit admin unlock. When an IP is provided, resets both the (account + IP) key and the
 * global account counter.
 */
export async function resetAccountLockout(params: {
  email: string;
  userId?: string | null;
  ip?: string | null;
}): Promise<void> {
  const emailNormalized = normalizeEmailForSecurity(params.email);
  if (!emailNormalized) return;

  const ipScopedKey = buildAccountIpLockoutKey(emailNormalized, params.ip);
  const keys = ipScopedKey ? [emailNormalized, ipScopedKey] : [emailNormalized];
  await Promise.all(keys.map((key) => resetLockoutByKey(key, params.userId ?? null)));
}

/**
 * Tracks distinct accounts attempted from a single IP within a 15-minute sliding window.
 * Triggers suspicious-IP escalation when an IP sprays >= 4 distinct accounts.
 */
export async function trackIpAccountAttempt(
  ip: string,
  normalizedEmail: string,
  nowMs = Date.now(),
): Promise<{ distinctAccounts: number; newlyFlaggedSuspicious: boolean }> {
  const cleanIp = ip.trim();
  if (!cleanIp || cleanIp === "unknown" || !normalizedEmail) {
    return { distinctAccounts: 0, newlyFlaggedSuspicious: false };
  }

  const acctHash = hashKeySegment(normalizedEmail);
  const ipHash = hashKeySegment(cleanIp);

  // Use Upstash Redis Set when configured for cross-instance spray detection
  const upstash = resolveUpstashConfig();
  if (upstash) {
    const setKey = `ms:spray:v1:${ipHash}`;
    const pipe = await upstashPipeline(upstash, [
      ["SADD", setKey, acctHash],
      ["PEXPIRE", setKey, IP_SPRAY_WINDOW_MS],
      ["SCARD", setKey],
    ]);
    const count = Number(pipe?.[2]?.result ?? 0);
    if (Number.isFinite(count) && count > 0) {
      if (count >= IP_SPRAY_DISTINCT_ACCOUNTS_THRESHOLD) {
        await recordSuspiciousIpStrike(cleanIp, nowMs, 2);
        return {
          distinctAccounts: count,
          newlyFlaggedSuspicious: count === IP_SPRAY_DISTINCT_ACCOUNTS_THRESHOLD,
        };
      }
      return { distinctAccounts: count, newlyFlaggedSuspicious: false };
    }
  }

  let entry = ipSprayTracker.get(ipHash);
  if (!entry || entry.windowEndsAtMs <= nowMs) {
    entry = {
      accounts: new Set<string>(),
      windowEndsAtMs: nowMs + IP_SPRAY_WINDOW_MS,
      flaggedSuspicious: false,
    };
    ipSprayTracker.set(ipHash, entry);
  }
  entry.accounts.add(acctHash);
  const count = entry.accounts.size;
  if (count >= IP_SPRAY_DISTINCT_ACCOUNTS_THRESHOLD && !entry.flaggedSuspicious) {
    entry.flaggedSuspicious = true;
    await recordSuspiciousIpStrike(cleanIp, nowMs, 2);
    return { distinctAccounts: count, newlyFlaggedSuspicious: true };
  }
  return { distinctAccounts: count, newlyFlaggedSuspicious: false };
}

/**
 * Silently resolves userId and admin role status for an email on the server side so
 * security audit logs can flag admin-targeted attacks without revealing existence to callers.
 */
export async function lookupUserSecurityMetaByEmail(
  email: string,
): Promise<{ userId: string | null; isAdmin: boolean }> {
  const emailNormalized = normalizeEmailForSecurity(email);
  if (!emailNormalized) return { userId: null, isAdmin: false };
  if (process.env["VITEST"] && process.env["AUTH_SECURITY_ENABLE_DB_IN_TESTS"] !== "1") {
    return { userId: null, isAdmin: false };
  }

  try {
    const raced = await raceWithTimeout(
      (async () => {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: profile } = await supabaseAdmin
          .from("profiles")
          .select("id")
          .eq("email", emailNormalized)
          .limit(1)
          .maybeSingle();

        const userId = profile?.id ?? null;
        if (!userId) return { userId: null, isAdmin: false };

        const { data: isAdminFlag } = await supabaseAdmin.rpc("has_role", {
          _user_id: userId,
          _role: "admin",
        });

        return { userId, isAdmin: isAdminFlag === true };
      })(),
      AUTH_SECURITY_META_TIMEOUT_MS,
    );
    return raced.timedOut ? { userId: null, isAdmin: false } : raced.value;
  } catch {
    return { userId: null, isAdmin: false };
  }
}

export type ProtectedAuthAction =
  | "login"
  | "signup"
  | "forgot-password"
  | "resend-verification"
  | "verify-otp"
  | "mfa-verify"
  | "refresh"
  | "change-password";

/**
 * Builds an HTTP 429 response for a temporarily locked account with the exact user-facing
 * lockout message and remaining lockout time metadata.
 */
export function buildAccountLockedResponse(
  lockout: AccountLockoutState,
  extraHeaders?: Record<string, string>,
): Response {
  const retryAfter = Math.max(1, lockout.remainingSeconds);
  const resetAtMs = lockout.lockedUntil
    ? Date.parse(lockout.lockedUntil)
    : Date.now() + retryAfter * 1000;
  const syntheticResult: RateLimitResult = {
    allowed: false,
    limit: resolveMaxFailedLoginAttempts(),
    remaining: 0,
    resetAtMs,
    retryAfterSeconds: retryAfter,
    backend: lockout.backend === "upstash" ? "upstash" : "memory",
  };
  return buildRateLimitedResponse(
    syntheticResult,
    extraHeaders,
    ACCOUNT_LOCKED_MESSAGE,
    "ACCOUNT_LOCKED",
  );
}

/**
 * Unified server-side IP + per-account rate-limit guard for every authentication endpoint:
 * login, signup, password reset, email verification, OTP/MFA verification, session refresh, and password change.
 */
export async function enforceAuthEndpointRateLimits(params: {
  action: ProtectedAuthAction;
  request: Request;
  identifier?: string | null;
  corsHeaders?: Record<string, string>;
  nowMs?: number;
}): Promise<{ allowed: true; clientIp: string } | { allowed: false; response: Response }> {
  const nowMs = params.nowMs ?? Date.now();
  const clientIp = getClientIpAddress(params.request);
  const normId = normalizeEmailForSecurity(params.identifier);
  const headers = params.corsHeaders ?? {};

  if (params.action === "login") {
    const ipLimit = await checkAdaptiveIpRateLimit("auth_login_ip", clientIp, { nowMs });
    if (!ipLimit.allowed) {
      logSecurityEvent({
        event: ipLimit.suspicious ? "auth.suspicious_ip" : "api.rate_limited",
        severity: "high",
        request: params.request,
        ipOverride: clientIp,
        identifier: normId || null,
        statusCode: 429,
        reason: "login_ip_rate_limited",
        details: {
          scope: "auth_login_ip",
          strikes: ipLimit.strikes,
          retryAfterSeconds: ipLimit.retryAfterSeconds,
        },
      });
      return {
        allowed: false,
        response: buildRateLimitedResponse(
          ipLimit,
          headers,
          "Too many login attempts from this network. Please try again later.",
        ),
      };
    }
    return { allowed: true, clientIp };
  }

  if (params.action === "signup") {
    const ipLimit = await checkAdaptiveIpRateLimit("auth_signup_ip", clientIp, { nowMs });
    if (!ipLimit.allowed) {
      logSecurityEvent({
        event: "auth.signup_rate_limited",
        severity: "high",
        request: params.request,
        ipOverride: clientIp,
        identifier: normId || null,
        statusCode: 429,
        reason: "signup_ip_rate_limited",
        details: { strikes: ipLimit.strikes, retryAfterSeconds: ipLimit.retryAfterSeconds },
      });
      return {
        allowed: false,
        response: buildRateLimitedResponse(
          ipLimit,
          headers,
          "Too many account registration attempts. Please try again later.",
        ),
      };
    }
    if (normId) {
      const acctLimit = await checkRateLimit("auth_signup_account", normId, { nowMs });
      if (!acctLimit.allowed) {
        logSecurityEvent({
          event: "auth.signup_rate_limited",
          severity: "warn",
          request: params.request,
          ipOverride: clientIp,
          identifier: normId,
          statusCode: 429,
          reason: "signup_account_rate_limited",
        });
        return {
          allowed: false,
          response: buildRateLimitedResponse(
            acctLimit,
            headers,
            "Too many account registration attempts. Please try again later.",
          ),
        };
      }
    }
    return { allowed: true, clientIp };
  }

  if (params.action === "forgot-password") {
    const ipLimit = await checkAdaptiveIpRateLimit("auth_reset_ip", clientIp, { nowMs });
    if (!ipLimit.allowed) {
      logSecurityEvent({
        event: "auth.password_reset_rate_limited",
        severity: "high",
        request: params.request,
        ipOverride: clientIp,
        identifier: normId || null,
        statusCode: 429,
        reason: "password_reset_ip_rate_limited",
        details: { strikes: ipLimit.strikes, retryAfterSeconds: ipLimit.retryAfterSeconds },
      });
      return {
        allowed: false,
        response: buildRateLimitedResponse(
          ipLimit,
          headers,
          "Too many password reset requests. Please try again later.",
        ),
      };
    }
    if (normId) {
      const acctLimit = await checkRateLimit("auth_reset_account", normId, { nowMs });
      if (!acctLimit.allowed) {
        logSecurityEvent({
          event: "auth.password_reset_rate_limited",
          severity: "warn",
          request: params.request,
          ipOverride: clientIp,
          identifier: normId,
          statusCode: 429,
          reason: "password_reset_account_rate_limited",
        });
        return {
          allowed: false,
          response: buildRateLimitedResponse(
            acctLimit,
            headers,
            "Too many password reset requests. Please try again later.",
          ),
        };
      }
    }
    return { allowed: true, clientIp };
  }

  if (params.action === "resend-verification") {
    const ipLimit = await checkAdaptiveIpRateLimit("auth_verify_email_ip", clientIp, { nowMs });
    if (!ipLimit.allowed) {
      logSecurityEvent({
        event: "auth.email_verification_rate_limited",
        severity: "high",
        request: params.request,
        ipOverride: clientIp,
        identifier: normId || null,
        statusCode: 429,
        reason: "email_verification_ip_rate_limited",
      });
      return {
        allowed: false,
        response: buildRateLimitedResponse(
          ipLimit,
          headers,
          "Too many email verification requests. Please try again later.",
        ),
      };
    }
    if (normId) {
      const acctLimit = await checkRateLimit("auth_verify_email_account", normId, { nowMs });
      if (!acctLimit.allowed) {
        logSecurityEvent({
          event: "auth.email_verification_rate_limited",
          severity: "warn",
          request: params.request,
          ipOverride: clientIp,
          identifier: normId,
          statusCode: 429,
          reason: "email_verification_account_rate_limited",
        });
        return {
          allowed: false,
          response: buildRateLimitedResponse(
            acctLimit,
            headers,
            "Too many email verification requests. Please try again later.",
          ),
        };
      }
    }
    return { allowed: true, clientIp };
  }

  if (params.action === "verify-otp" || params.action === "mfa-verify") {
    const ipLimit = await checkAdaptiveIpRateLimit("auth_otp_ip", clientIp, { nowMs });
    if (!ipLimit.allowed) {
      logSecurityEvent({
        event: "auth.otp_rate_limited",
        severity: "high",
        request: params.request,
        ipOverride: clientIp,
        identifier: normId || null,
        statusCode: 429,
        reason: "otp_ip_rate_limited",
      });
      return {
        allowed: false,
        response: buildRateLimitedResponse(
          ipLimit,
          headers,
          "Too many verification attempts. Please try again later.",
        ),
      };
    }
    if (normId) {
      const acctLimit = await checkRateLimit("auth_otp_account", normId, { nowMs });
      if (!acctLimit.allowed) {
        logSecurityEvent({
          event: "auth.otp_rate_limited",
          severity: "high",
          request: params.request,
          ipOverride: clientIp,
          identifier: normId,
          statusCode: 429,
          reason: "otp_account_rate_limited",
        });
        return {
          allowed: false,
          response: buildRateLimitedResponse(
            acctLimit,
            headers,
            "Too many verification attempts. Please wait before trying again.",
          ),
        };
      }
    }
    return { allowed: true, clientIp };
  }

  if (params.action === "change-password") {
    const ipLimit = await checkAdaptiveIpRateLimit("auth_password_change", clientIp, { nowMs });
    if (!ipLimit.allowed) {
      logSecurityEvent({
        event: "api.rate_limited",
        severity: "high",
        request: params.request,
        ipOverride: clientIp,
        identifier: normId || null,
        statusCode: 429,
        reason: "password_change_rate_limited",
      });
      return {
        allowed: false,
        response: buildRateLimitedResponse(
          ipLimit,
          headers,
          "Too many password change attempts. Please wait before trying again.",
        ),
      };
    }
    return { allowed: true, clientIp };
  }

  // Session refresh / creation
  const sessionLimit = await checkAdaptiveIpRateLimit("auth_session_ip", clientIp, { nowMs });
  if (!sessionLimit.allowed) {
    logSecurityEvent({
      event: "auth.session_rate_limited",
      severity: "warn",
      request: params.request,
      ipOverride: clientIp,
      statusCode: 429,
      reason: "session_ip_rate_limited",
    });
    return {
      allowed: false,
      response: buildRateLimitedResponse(
        sessionLimit,
        headers,
        "Too many session requests. Please wait a moment and try again.",
      ),
    };
  }
  return { allowed: true, clientIp };
}

/**
 * Returns active and recent temporary account lockout records for the Admin Security Dashboard.
 * Never exposes passwords, session tokens, or unredacted sensitive credentials.
 */
export async function listAccountLockoutsForAdmin(
  limit = 100,
): Promise<AccountLockoutAdminRow[]> {
  const nowMs = Date.now();
  const safeLimit = Math.max(1, Math.min(limit, 200));

  try {
    if (!process.env["VITEST"] || process.env["AUTH_SECURITY_ENABLE_DB_IN_TESTS"] === "1") {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabaseAdmin as any)
        .from("auth_account_lockouts")
        .select(
          "email_normalized, user_id, failed_attempts, lockout_level, locked_until, last_failed_at, last_locked_at, last_ip_hint, updated_at",
        )
        .or("failed_attempts.gt.0,locked_until.not.is.null")
        .order("updated_at", { ascending: false })
        .limit(safeLimit);

      if (!error && Array.isArray(data)) {
        return (
          data as Array<{
            email_normalized: string;
            user_id: string | null;
            failed_attempts: number;
            lockout_level: number;
            locked_until: string | null;
            last_failed_at: string | null;
            last_locked_at: string | null;
            last_ip_hint: string;
          }>
        ).map((row) => {
          const untilMs = row.locked_until ? Date.parse(row.locked_until) : 0;
          const isCurrentlyLocked = untilMs > nowMs;
          return {
            emailNormalized: row.email_normalized,
            identifierHint: maskIdentifierForLog(stripIpScopeFromKey(row.email_normalized)) ?? "***",
            userId: row.user_id ?? null,
            failedAttempts: Number(row.failed_attempts ?? 0),
            lockoutLevel: Number(row.lockout_level ?? 0),
            lockedUntil: row.locked_until ?? null,
            lastFailedAt: row.last_failed_at ?? null,
            lastLockedAt: row.last_locked_at ?? null,
            lastIpHint: row.last_ip_hint || "unknown",
            isCurrentlyLocked,
            remainingSeconds: isCurrentlyLocked ? Math.max(1, Math.ceil((untilMs - nowMs) / 1000)) : 0,
          };
        });
      }
    }
  } catch {
    // Fall back to in-memory records
  }

  return Array.from(memoryLockouts.values())
    .filter((r) => r.failedAttempts > 0 || (r.lockedUntilMs !== null && r.lockedUntilMs > nowMs))
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, safeLimit)
    .map((rec) => {
      const isCurrentlyLocked = Boolean(rec.lockedUntilMs && rec.lockedUntilMs > nowMs);
      return {
        emailNormalized: rec.emailNormalized,
        identifierHint: maskIdentifierForLog(stripIpScopeFromKey(rec.emailNormalized)) ?? "***",
        userId: rec.userId,
        failedAttempts: rec.failedAttempts,
        lockoutLevel: rec.lockoutLevel,
        lockedUntil: rec.lockedUntilMs ? new Date(rec.lockedUntilMs).toISOString() : null,
        lastFailedAt: rec.lastFailedAtMs ? new Date(rec.lastFailedAtMs).toISOString() : null,
        lastLockedAt: rec.lastLockedAtMs ? new Date(rec.lastLockedAtMs).toISOString() : null,
        lastIpHint: rec.lastIpHint || "unknown",
        isCurrentlyLocked,
        remainingSeconds:
          isCurrentlyLocked && rec.lockedUntilMs
            ? Math.max(1, Math.ceil((rec.lockedUntilMs - nowMs) / 1000))
            : 0,
      };
    });
}

/** Test-only helper to clear in-memory lockout and IP spray state between tests. */
export function _resetAuthSecurityForTests(): void {
  memoryLockouts.clear();
  accountMutexQueue.clear();
  ipSprayTracker.clear();
}
