// Server-only device management and Maximum 3 Devices Per User enforcement across Web & Android.
// SECURITY: Enforces limits, session revocation, and temporary blocks exclusively on the backend.

import crypto from "node:crypto";
import { executeDatabaseSql } from "./db.server";
import { getServerEnv } from "./env.server";
import {
  buildConnectedDevicesSummary,
  buildDeviceLimitErrorMessage,
  buildFriendlyDeviceName,
  clampMaxDevices,
  DEFAULT_DEVICE_SETTINGS,
  DEFAULT_MAX_DEVICES,
  isDeviceCurrentlyBlocked,
  normalizeDeviceType,
  sanitizeRawDeviceId,
  type DeviceEventRow,
  type DevicePlatform,
  type DeviceSettings,
  type DeviceType,
  type UserDeviceRow,
} from "./device-rules";

export const DEVICE_SETUP_SQL = `-- Run once in Supabase SQL Editor if DATABASE_URL is not configured for auto-setup:
CREATE TABLE IF NOT EXISTS public.device_settings (
  id text PRIMARY KEY DEFAULT 'default',
  max_devices_per_user integer NOT NULL DEFAULT 3 CHECK (max_devices_per_user >= 1 AND max_devices_per_user <= 20),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.device_settings (id, max_devices_per_user)
VALUES ('default', 3)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.user_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  device_id_hash text NOT NULL,
  device_name text NOT NULL DEFAULT 'Unknown Device',
  device_type text NOT NULL DEFAULT 'Browser',
  platform text NOT NULL DEFAULT 'web',
  user_agent text NOT NULL DEFAULT '',
  ip_hint text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active',
  blocked_until timestamptz NULL,
  block_reason text NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  last_active_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz NULL,
  CONSTRAINT user_devices_unique_user_device UNIQUE (user_id, device_id_hash)
);

CREATE INDEX IF NOT EXISTS idx_user_devices_user_status ON public.user_devices (user_id, status, last_active_at DESC);

CREATE TABLE IF NOT EXISTS public.device_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  device_record_id uuid NULL,
  device_name text NOT NULL DEFAULT '',
  device_type text NOT NULL DEFAULT 'Browser',
  event_type text NOT NULL,
  actor_user_id uuid NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_device_events_time ON public.device_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_device_events_user ON public.device_events (user_id, created_at DESC);

ALTER TABLE public.device_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.device_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.device_settings TO authenticated;
GRANT ALL ON TABLE public.device_settings TO service_role;
DROP POLICY IF EXISTS "Authenticated read device settings" ON public.device_settings;
CREATE POLICY "Authenticated read device settings"
  ON public.device_settings FOR SELECT TO authenticated USING (true);

ALTER TABLE public.user_devices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_devices FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_devices TO authenticated;
GRANT ALL ON TABLE public.user_devices TO service_role;
DROP POLICY IF EXISTS "Users read own devices" ON public.user_devices;
CREATE POLICY "Users read own devices"
  ON public.user_devices FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Admins read all devices" ON public.user_devices;
CREATE POLICY "Admins read all devices"
  ON public.user_devices FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'));

ALTER TABLE public.device_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.device_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.device_events TO authenticated;
GRANT ALL ON TABLE public.device_events TO service_role;
DROP POLICY IF EXISTS "Admins read device events" ON public.device_events;
CREATE POLICY "Admins read device events"
  ON public.device_events FOR SELECT TO authenticated USING (public.has_role(auth.uid(), 'admin'));

NOTIFY pgrst, 'reload schema';`;

// Ephemeral fallback secret if none configured in env (lazily initialized on first request-scope use
// because Cloudflare Workers disallows crypto.randomBytes() during global/module evaluation).
const globalDeviceSecretState = globalThis as unknown as {
  __msEphemeralDeviceSecret?: string;
};

function getDeviceSigningSecret(): string {
  const configured = getServerEnv("SUPABASE_SERVICE_ROLE_KEY");
  if (configured) {
    return crypto
      .createHmac("sha256", configured)
      .update("moviestream:device-swap:v1")
      .digest("hex");
  }
  if (!globalDeviceSecretState.__msEphemeralDeviceSecret) {
    globalDeviceSecretState.__msEphemeralDeviceSecret = crypto.randomBytes(32).toString("hex");
  }
  return globalDeviceSecretState.__msEphemeralDeviceSecret;
}

/**
 * Hashes a client-supplied device identifier with a server-side key so raw hardware IDs
 * are never stored in plaintext while remaining 100% deterministic across logins & reinstalls.
 */
export function hashDeviceIdentifier(rawDeviceId: string): string {
  const clean = sanitizeRawDeviceId(rawDeviceId);
  if (!clean) {
    throw new Error("A valid device identifier is required.");
  }
  return crypto.createHash("sha256").update(`movieroom-device:v1:${clean}`).digest("hex");
}

function maskIpHint(ip?: string | null): string {
  const raw = (ip ?? "").split(",")[0]?.trim() ?? "";
  if (!raw) return "";
  if (raw.includes(".")) {
    const parts = raw.split(".");
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (raw.includes(":")) {
    return `${raw.split(":").slice(0, 3).join(":")}::*`;
  }
  return "";
}

/**
 * Creates a short-lived (5 minute), HMAC-signed token scoped ONLY to removing one existing
 * device when a user hits the 3-device limit on login. Cannot access catalog, streams, or payments.
 */
export function createDeviceSwapToken(userId: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      uid: userId,
      scope: "device-swap",
      exp: Math.floor(Date.now() / 1000) + 300,
    }),
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getDeviceSigningSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyDeviceSwapToken(token: string | null | undefined): { userId: string } | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  const expected = crypto
    .createHmac("sha256", getDeviceSigningSecret())
    .update(payload)
    .digest("base64url");
  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      uid?: string;
      scope?: string;
      exp?: number;
    };
    if (
      parsed.scope !== "device-swap" ||
      !parsed.uid ||
      !parsed.exp ||
      parsed.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return { userId: parsed.uid };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Schema readiness & per-user serialization lock (prevents race conditions)
// ---------------------------------------------------------------------------

let _schemaVerified = false;
let _inFlightDeviceCheck: Promise<boolean> | null = null;
let _lastPgFailureAt = 0;
let _tablesAvailable = true;

const deviceLocks = new Map<string, Promise<unknown>>();

async function withUserDeviceLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = deviceLocks.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  deviceLocks.set(userId, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (deviceLocks.get(userId) === chained) {
      deviceLocks.delete(userId);
    }
  }
}

function isMissingTableError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const msg = (error.message ?? "").toLowerCase();
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    error.code === "PGRST204" ||
    msg.includes("does not exist") ||
    msg.includes("schema cache")
  );
}

async function getAdminClient() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return supabaseAdmin as any;
}

export async function ensureDeviceSchema(): Promise<boolean> {
  if (_schemaVerified && _tablesAvailable) return true;
  const isWorkersRuntime =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
  if (!isWorkersRuntime && _inFlightDeviceCheck) return _inFlightDeviceCheck;

  const runCheck = (async (): Promise<boolean> => {
    try {
      const admin = await getAdminClient();
      const probe = await admin.from("device_settings").select("id").limit(1);
      if (!probe.error || !isMissingTableError(probe.error)) {
        _schemaVerified = true;
        _tablesAvailable = true;
        return true;
      }
    } catch {
      // fall through
    }

    if (_lastPgFailureAt > 0 && Date.now() - _lastPgFailureAt < 30_000) {
      _tablesAvailable = false;
      return false;
    }

    const res = await executeDatabaseSql(DEVICE_SETUP_SQL);
    if (res.ok) {
      _schemaVerified = true;
      _tablesAvailable = true;
      _lastPgFailureAt = 0;
      return true;
    }

    _lastPgFailureAt = Date.now();
    _tablesAvailable = false;
    return false;
  })();

  if (isWorkersRuntime) return runCheck;

  _inFlightDeviceCheck = runCheck.finally(() => {
    if (_inFlightDeviceCheck === runCheck) {
      _inFlightDeviceCheck = null;
    }
  });
  return _inFlightDeviceCheck;
}

export function _resetDeviceSchemaCacheForTests(): void {
  _schemaVerified = false;
  _inFlightDeviceCheck = null;
  _lastPgFailureAt = 0;
  _tablesAvailable = true;
}

export async function getDeviceSettings(): Promise<DeviceSettings> {
  await ensureDeviceSchema();
  const admin = await getAdminClient();
  const { data, error } = await admin
    .from("device_settings")
    .select("*")
    .eq("id", "default")
    .maybeSingle();

  if (error || !data) {
    if (error && isMissingTableError(error)) {
      _tablesAvailable = false;
    }
    return { ...DEFAULT_DEVICE_SETTINGS };
  }

  return {
    id: String(data.id ?? "default"),
    max_devices_per_user: clampMaxDevices(data.max_devices_per_user ?? DEFAULT_MAX_DEVICES),
    updated_at: String(data.updated_at ?? new Date().toISOString()),
  };
}

async function logDeviceEvent(params: {
  userId: string;
  deviceRecordId?: string | null;
  deviceName: string;
  deviceType: string;
  eventType: DeviceEventRow["event_type"];
  actorUserId?: string | null;
  details?: Record<string, unknown>;
}): Promise<void> {
  const admin = await getAdminClient();
  try {
    await admin.from("device_events").insert({
      id: crypto.randomUUID(),
      user_id: params.userId,
      device_record_id: params.deviceRecordId ?? null,
      device_name: params.deviceName,
      device_type: params.deviceType,
      event_type: params.eventType,
      actor_user_id: params.actorUserId ?? params.userId,
      details: params.details ?? {},
      created_at: new Date().toISOString(),
    });
  } catch {
    // Audit logging is best-effort
  }
}

export type PublicDeviceItem = {
  id: string;
  deviceName: string;
  deviceType: DeviceType;
  platform: DevicePlatform;
  status: UserDeviceRow["status"];
  registeredAt: string;
  lastActiveAt: string;
  isCurrentDevice: boolean;
  blockedUntil: string | null;
};

function toPublicDeviceItem(row: UserDeviceRow, currentDeviceHash?: string | null): PublicDeviceItem {
  return {
    id: row.id,
    deviceName: row.device_name,
    deviceType: normalizeDeviceType(row.device_type, row.user_agent),
    platform: row.platform === "android" ? "android" : "web",
    status: row.status,
    registeredAt: row.registered_at,
    lastActiveAt: row.last_active_at,
    isCurrentDevice: Boolean(currentDeviceHash && row.device_id_hash === currentDeviceHash),
    blockedUntil: row.blocked_until ?? null,
  };
}

export type RegisterDeviceResult =
  | {
      allowed: true;
      device: PublicDeviceItem;
      activeCount: number;
      maxDevices: number;
      remainingSlots: number;
      summary: string;
    }
  | {
      allowed: false;
      code: "DEVICE_LIMIT_REACHED" | "DEVICE_BLOCKED";
      message: string;
      activeCount: number;
      maxDevices: number;
      remainingSlots: number;
      devices: PublicDeviceItem[];
      deviceSwapToken?: string;
    };

/**
 * Registers or verifies a device during login/session creation across Web and Android.
 * Serialized per user to prevent concurrent logins from bypassing the 3-device limit
 * or inserting duplicate device rows.
 */
export async function registerOrVerifyDeviceServer(params: {
  userId: string;
  deviceId: string;
  deviceName?: string | null;
  deviceType?: string | null;
  platform?: DevicePlatform;
  userAgent?: string | null;
  ipAddress?: string | null;
  now?: Date;
}): Promise<RegisterDeviceResult> {
  const cleanId = sanitizeRawDeviceId(params.deviceId);
  if (!cleanId) {
    throw new Error("Missing device identifier");
  }
  const deviceHash = hashDeviceIdentifier(cleanId);
  const resolvedType = normalizeDeviceType(params.deviceType, params.userAgent);
  const resolvedName = buildFriendlyDeviceName(params.deviceName, resolvedType, params.userAgent);
  const resolvedPlatform: DevicePlatform =
    params.platform ??
    (resolvedType === "Android" &&
    ((params.userAgent ?? "").includes("MovieStreamAndroid") ||
      (params.userAgent ?? "").includes("MovieRoomAndroid"))
      ? "android"
      : "web");
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();

  return withUserDeviceLock(params.userId, async () => {
    const ready = await ensureDeviceSchema();
    const settings = await getDeviceSettings();
    const maxDevices = settings.max_devices_per_user;

    if (!ready && !_tablesAvailable) {
      // Do not break logins if Supabase tables haven't been created yet
      return {
        allowed: true,
        device: {
          id: deviceHash.slice(0, 16),
          deviceName: resolvedName,
          deviceType: resolvedType,
          platform: resolvedPlatform,
          status: "active",
          registeredAt: nowIso,
          lastActiveAt: nowIso,
          isCurrentDevice: true,
          blockedUntil: null,
        },
        activeCount: 1,
        maxDevices,
        remainingSlots: Math.max(0, maxDevices - 1),
        summary: buildConnectedDevicesSummary(1, maxDevices),
      };
    }

    const admin = await getAdminClient();

    // Primary path: atomic Postgres RPC with per-user transaction advisory lock
    try {
      const candidateId = crypto.randomUUID();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: rpcRows, error: rpcErr } = await (admin as any).rpc(
        "register_user_device_atomic",
        {
          p_id: candidateId,
          p_user_id: params.userId,
          p_device_id_hash: deviceHash,
          p_device_name: resolvedName,
          p_device_type: resolvedType,
          p_platform: resolvedPlatform,
          p_user_agent: (params.userAgent ?? "").slice(0, 300),
          p_ip_hint: maskIpHint(params.ipAddress),
          p_max_devices: maxDevices,
        },
      );
      if (!rpcErr && Array.isArray(rpcRows) && rpcRows[0]?.outcome) {
        const res = rpcRows[0] as {
          outcome: string;
          device_id: string | null;
          active_count: number;
          blocked_until: string | null;
        };
        if (res.outcome === "blocked") {
          const untilText = res.blocked_until
            ? ` until ${new Date(res.blocked_until).toLocaleString("en-UG")}`
            : "";
          return {
            allowed: false,
            code: "DEVICE_BLOCKED",
            message: `This device has been blocked by an administrator${untilText}.`,
            activeCount: Number(res.active_count ?? 0),
            maxDevices,
            remainingSlots: 0,
            devices: [],
          };
        }
        if (res.outcome === "limit_reached") {
          const { data: activeRows } = await admin
            .from("user_devices")
            .select("*")
            .eq("user_id", params.userId)
            .eq("status", "active")
            .order("last_active_at", { ascending: false });
          const activeList = (activeRows ?? []) as UserDeviceRow[];
          await logDeviceEvent({
            userId: params.userId,
            deviceRecordId: res.device_id ?? null,
            deviceName: resolvedName,
            deviceType: resolvedType,
            eventType: "limit_blocked",
            details: { active_count: activeList.length, max_devices: maxDevices, platform: resolvedPlatform },
          });
          return {
            allowed: false,
            code: "DEVICE_LIMIT_REACHED",
            message: buildDeviceLimitErrorMessage(maxDevices),
            activeCount: activeList.length,
            maxDevices,
            remainingSlots: 0,
            devices: activeList.map((d) => toPublicDeviceItem(d, deviceHash)),
            deviceSwapToken: createDeviceSwapToken(params.userId),
          };
        }
        if (res.outcome === "registered" || res.outcome === "reactivated") {
          await logDeviceEvent({
            userId: params.userId,
            deviceRecordId: res.device_id ?? candidateId,
            deviceName: resolvedName,
            deviceType: resolvedType,
            eventType: res.outcome === "reactivated" ? "login" : "registered",
            details: { reactivated: res.outcome === "reactivated", platform: resolvedPlatform },
          });
        }
        const nextCount = Number(res.active_count ?? 1);
        return {
          allowed: true,
          device: {
            id: res.device_id ?? candidateId,
            deviceName: resolvedName,
            deviceType: resolvedType,
            platform: resolvedPlatform,
            status: "active",
            registeredAt: nowIso,
            lastActiveAt: nowIso,
            isCurrentDevice: true,
            blockedUntil: null,
          },
          activeCount: nextCount,
          maxDevices,
          remainingSlots: Math.max(0, maxDevices - nextCount),
          summary: buildConnectedDevicesSummary(nextCount, maxDevices),
        };
      }
      if (rpcErr && rpcErr.code && rpcErr.code !== "42883" && rpcErr.code !== "PGRST202") {
        throw rpcErr;
      }
    } catch (rpcCatchErr) {
      const code = (rpcCatchErr as { code?: string } | null)?.code;
      if (code && code !== "42883" && code !== "PGRST202") {
        throw rpcCatchErr;
      }
    }

    const { data: rows, error } = await admin
      .from("user_devices")
      .select("*")
      .eq("user_id", params.userId)
      .order("last_active_at", { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        _tablesAvailable = false;
        return {
          allowed: true,
          device: {
            id: deviceHash.slice(0, 16),
            deviceName: resolvedName,
            deviceType: resolvedType,
            platform: resolvedPlatform,
            status: "active",
            registeredAt: nowIso,
            lastActiveAt: nowIso,
            isCurrentDevice: true,
            blockedUntil: null,
          },
          activeCount: 1,
          maxDevices,
          remainingSlots: Math.max(0, maxDevices - 1),
          summary: buildConnectedDevicesSummary(1, maxDevices),
        };
      }
      throw new Error(error.message || "Could not check registered devices");
    }

    const allDevices = (rows ?? []) as UserDeviceRow[];
    const existing = allDevices.find((d) => d.device_id_hash === deviceHash) ?? null;

    // 1. Check if this device is temporarily or permanently blocked by an admin
    if (existing && isDeviceCurrentlyBlocked(existing, now)) {
      const untilText = existing.blocked_until
        ? ` until ${new Date(existing.blocked_until).toLocaleString("en-UG")}`
        : "";
      return {
        allowed: false,
        code: "DEVICE_BLOCKED",
        message: `This device has been blocked by an administrator${untilText}.`,
        activeCount: allDevices.filter((d) => d.status === "active").length,
        maxDevices,
        remainingSlots: 0,
        devices: allDevices
          .filter((d) => d.status === "active")
          .map((d) => toPublicDeviceItem(d, deviceHash)),
      };
    }

    const activeDevices = allDevices.filter((d) => d.status === "active");

    // 2. Repeated login from an already-active registered device -> update last_active_at, NO duplicate!
    if (existing && existing.status === "active") {
      await admin
        .from("user_devices")
        .update({
          device_name: resolvedName,
          device_type: resolvedType,
          platform: resolvedPlatform,
          user_agent: (params.userAgent ?? "").slice(0, 300),
          ip_hint: maskIpHint(params.ipAddress),
          last_active_at: nowIso,
        })
        .eq("id", existing.id);

      const updated: UserDeviceRow = {
        ...existing,
        device_name: resolvedName,
        device_type: resolvedType,
        platform: resolvedPlatform,
        last_active_at: nowIso,
      };
      return {
        allowed: true,
        device: toPublicDeviceItem(updated, deviceHash),
        activeCount: activeDevices.length,
        maxDevices,
        remainingSlots: Math.max(0, maxDevices - activeDevices.length),
        summary: buildConnectedDevicesSummary(activeDevices.length, maxDevices),
      };
    }

    // 3. New or previously revoked/expired-block device -> enforce max device limit!
    if (activeDevices.length >= maxDevices) {
      await logDeviceEvent({
        userId: params.userId,
        deviceRecordId: existing?.id ?? null,
        deviceName: resolvedName,
        deviceType: resolvedType,
        eventType: "limit_blocked",
        details: {
          active_count: activeDevices.length,
          max_devices: maxDevices,
          platform: resolvedPlatform,
        },
      });
      return {
        allowed: false,
        code: "DEVICE_LIMIT_REACHED",
        message: buildDeviceLimitErrorMessage(maxDevices),
        activeCount: activeDevices.length,
        maxDevices,
        remainingSlots: 0,
        devices: activeDevices.map((d) => toPublicDeviceItem(d, deviceHash)),
        deviceSwapToken: createDeviceSwapToken(params.userId),
      };
    }

    // 4. Reactivate previously revoked/unblocked record OR insert brand-new record
    if (existing) {
      const updatedRow: UserDeviceRow = {
        ...existing,
        device_name: resolvedName,
        device_type: resolvedType,
        platform: resolvedPlatform,
        user_agent: (params.userAgent ?? "").slice(0, 300),
        ip_hint: maskIpHint(params.ipAddress),
        status: "active",
        blocked_until: null,
        block_reason: null,
        revoked_at: null,
        last_active_at: nowIso,
      };
      await admin
        .from("user_devices")
        .update({
          device_name: updatedRow.device_name,
          device_type: updatedRow.device_type,
          platform: updatedRow.platform,
          user_agent: updatedRow.user_agent,
          ip_hint: updatedRow.ip_hint,
          status: "active",
          blocked_until: null,
          block_reason: null,
          revoked_at: null,
          last_active_at: nowIso,
        })
        .eq("id", existing.id);

      await logDeviceEvent({
        userId: params.userId,
        deviceRecordId: existing.id,
        deviceName: resolvedName,
        deviceType: resolvedType,
        eventType: "login",
        details: { reactivated: true, platform: resolvedPlatform },
      });

      const nextCount = activeDevices.length + 1;
      return {
        allowed: true,
        device: toPublicDeviceItem(updatedRow, deviceHash),
        activeCount: nextCount,
        maxDevices,
        remainingSlots: Math.max(0, maxDevices - nextCount),
        summary: buildConnectedDevicesSummary(nextCount, maxDevices),
      };
    }

    const newRow: UserDeviceRow = {
      id: crypto.randomUUID(),
      user_id: params.userId,
      device_id_hash: deviceHash,
      device_name: resolvedName,
      device_type: resolvedType,
      platform: resolvedPlatform,
      user_agent: (params.userAgent ?? "").slice(0, 300),
      ip_hint: maskIpHint(params.ipAddress),
      status: "active",
      blocked_until: null,
      block_reason: null,
      registered_at: nowIso,
      last_active_at: nowIso,
      revoked_at: null,
    };

    const { error: insErr } = await admin.from("user_devices").insert(newRow);
    if (insErr) {
      throw new Error(insErr.message || "Could not register device");
    }

    await logDeviceEvent({
      userId: params.userId,
      deviceRecordId: newRow.id,
      deviceName: resolvedName,
      deviceType: resolvedType,
      eventType: "registered",
      details: { platform: resolvedPlatform },
    });

    const nextCount = activeDevices.length + 1;
    return {
      allowed: true,
      device: toPublicDeviceItem(newRow, deviceHash),
      activeCount: nextCount,
      maxDevices,
      remainingSlots: Math.max(0, maxDevices - nextCount),
      summary: buildConnectedDevicesSummary(nextCount, maxDevices),
    };
  });
}

/**
 * Checks if a device's session is still active (not remotely revoked or blocked).
 * Used on authenticated requests/page loads to enforce instant remote logout.
 */
export async function verifyActiveDeviceSessionServer(params: {
  userId: string;
  deviceId: string | null | undefined;
  now?: Date;
}): Promise<{ valid: boolean; reason: "active" | "revoked" | "blocked" | "unregistered" | "tables-unready"; message?: string }> {
  const cleanId = sanitizeRawDeviceId(params.deviceId);
  if (!cleanId) {
    return {
      valid: false,
      reason: "unregistered",
      message: "A registered device ID is required to continue. Please sign in again.",
    };
  }
  const ready = await ensureDeviceSchema();
  if (!ready && !_tablesAvailable) {
    return { valid: true, reason: "tables-unready" };
  }

  const deviceHash = hashDeviceIdentifier(cleanId);
  const admin = await getAdminClient();
  const { data: row, error } = await admin
    .from("user_devices")
    .select("*")
    .eq("user_id", params.userId)
    .eq("device_id_hash", deviceHash)
    .maybeSingle();

  if (error) {
    if (isMissingTableError(error)) return { valid: true, reason: "tables-unready" };
    return { valid: true, reason: "active" };
  }
  if (!row) {
    return { valid: false, reason: "unregistered", message: "This device was removed from your account. Please sign in again." };
  }

  const device = row as UserDeviceRow;
  const now = params.now ?? new Date();
  if (isDeviceCurrentlyBlocked(device, now)) {
    return {
      valid: false,
      reason: "blocked",
      message: "This device has been blocked by an administrator.",
    };
  }
  if (device.status === "revoked") {
    return {
      valid: false,
      reason: "revoked",
      message: "This device was logged out remotely. Sign in again to reconnect.",
    };
  }

  // Throttled heartbeat update (every 5 minutes)
  const lastMs = new Date(device.last_active_at).getTime();
  if (!Number.isFinite(lastMs) || now.getTime() - lastMs > 5 * 60 * 1000) {
    try {
      await admin
        .from("user_devices")
        .update({ last_active_at: now.toISOString() })
        .eq("id", device.id);
    } catch {
      // Heartbeat update is best-effort
    }
  }

  return { valid: true, reason: "active" };
}

export type UserDevicesListResult = {
  devices: PublicDeviceItem[];
  activeCount: number;
  maxDevices: number;
  remainingSlots: number;
  summary: string;
};

export async function listUserDevicesServer(
  userId: string,
  currentDeviceId?: string | null,
): Promise<UserDevicesListResult> {
  const ready = await ensureDeviceSchema();
  const settings = await getDeviceSettings();
  const maxDevices = settings.max_devices_per_user;

  if (!ready && !_tablesAvailable) {
    return {
      devices: [],
      activeCount: 0,
      maxDevices,
      remainingSlots: maxDevices,
      summary: buildConnectedDevicesSummary(0, maxDevices),
    };
  }

  const currentHash = sanitizeRawDeviceId(currentDeviceId)
    ? hashDeviceIdentifier(sanitizeRawDeviceId(currentDeviceId))
    : null;

  const admin = await getAdminClient();
  const { data: rows } = await admin
    .from("user_devices")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("last_active_at", { ascending: false });

  const activeRows = (rows ?? []) as UserDeviceRow[];
  const devices = activeRows.map((r) => toPublicDeviceItem(r, currentHash));
  return {
    devices,
    activeCount: devices.length,
    maxDevices,
    remainingSlots: Math.max(0, maxDevices - devices.length),
    summary: buildConnectedDevicesSummary(devices.length, maxDevices),
  };
}

/**
 * Removes or remotely logs out one of the user's devices.
 * Strictly checks ownership (`row.user_id === userId`) unless performed by an admin.
 */
export async function removeOrRevokeUserDeviceServer(params: {
  userId: string;
  deviceRecordId: string;
  action: "remove" | "revoke";
  actorUserId?: string;
}): Promise<UserDevicesListResult> {
  return withUserDeviceLock(params.userId, async () => {
    await ensureDeviceSchema();
    const admin = await getAdminClient();

    const { data: existing, error } = await admin
      .from("user_devices")
      .select("*")
      .eq("id", params.deviceRecordId)
      .eq("user_id", params.userId)
      .maybeSingle();

    if (error || !existing) {
      throw new Error("Device not found on your account.");
    }

    const row = existing as UserDeviceRow;
    const nowIso = new Date().toISOString();

    if (params.action === "remove") {
      await admin.from("user_devices").delete().eq("id", row.id).eq("user_id", params.userId);
    } else {
      await admin
        .from("user_devices")
        .update({ status: "revoked", revoked_at: nowIso })
        .eq("id", row.id)
        .eq("user_id", params.userId);
    }

    await logDeviceEvent({
      userId: params.userId,
      deviceRecordId: row.id,
      deviceName: row.device_name,
      deviceType: row.device_type,
      eventType: params.action === "remove" ? "removed" : "revoked",
      actorUserId: params.actorUserId ?? params.userId,
    });

    return listUserDevicesServer(params.userId);
  });
}

export async function revokeCurrentDeviceOnLogout(userId: string, rawDeviceId?: string | null): Promise<void> {
  const cleanId = sanitizeRawDeviceId(rawDeviceId);
  if (!cleanId) return;
  const ready = await ensureDeviceSchema();
  if (!ready && !_tablesAvailable) return;
  const deviceHash = hashDeviceIdentifier(cleanId);
  const admin = await getAdminClient();
  const nowIso = new Date().toISOString();
  try {
    await admin
      .from("user_devices")
      .update({ status: "revoked", revoked_at: nowIso })
      .eq("user_id", userId)
      .eq("device_id_hash", deviceHash);
  } catch {
    // Logout revocation is best-effort
  }
}

// ---------------------------------------------------------------------------
// Admin Device Management
// ---------------------------------------------------------------------------

export type AdminDeviceView = {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  deviceName: string;
  deviceType: DeviceType;
  platform: DevicePlatform;
  ipHint: string;
  status: UserDeviceRow["status"];
  blockedUntil: string | null;
  blockReason: string | null;
  registeredAt: string;
  lastActiveAt: string;
  revokedAt: string | null;
};

export type AdminDevicesDashboardData = {
  tablesReady: boolean;
  setupSql: string;
  settings: DeviceSettings;
  stats: {
    totalActiveDevices: number;
    usersAtLimit: number;
    blockedDevices: number;
    revokedDevices: number;
  };
  devices: AdminDeviceView[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
  events: Array<DeviceEventRow & { userEmail: string; actorEmail: string }>;
};

export async function getAdminDevicesDataServer(params?: {
  page?: number | undefined;
  pageSize?: number | undefined;
  status?: "all" | "active" | "revoked" | "blocked" | undefined;
  search?: string | undefined;
  includeEvents?: boolean | undefined;
}): Promise<AdminDevicesDashboardData> {
  const { buildPaginatedResult, normalizePagination, sanitizePostgrestSearch } =
    await import("./admin-pagination");
  const { page, pageSize, from, to } = normalizePagination(params?.page, params?.pageSize, {
    defaultPageSize: 25,
    maxPageSize: 100,
  });

  const ready = await ensureDeviceSchema();
  if (!ready && !_tablesAvailable) {
    return {
      tablesReady: false,
      setupSql: DEVICE_SETUP_SQL,
      settings: { ...DEFAULT_DEVICE_SETTINGS },
      stats: { totalActiveDevices: 0, usersAtLimit: 0, blockedDevices: 0, revokedDevices: 0 },
      devices: [],
      total: 0,
      page,
      pageSize,
      totalPages: 1,
      hasNextPage: false,
      hasPrevPage: false,
      events: [],
    };
  }

  const admin = await getAdminClient();
  const statusFilter = params?.status ?? "all";
  const search = sanitizePostgrestSearch(params?.search);
  const includeEvents = params?.includeEvents ?? true;

  let matchedUserIds: string[] | null = null;
  if (search) {
    const pat = `%${search}%`;
    const { data: matchedProfiles } = await admin
      .from("profiles")
      .select("id")
      .or(`full_name.ilike.${pat},email.ilike.${pat}`)
      .limit(300);
    matchedUserIds = (matchedProfiles ?? []).map((p: { id: string }) => p.id);
  }

  let devicesQuery = admin
    .from("user_devices")
    .select(
      "id, user_id, device_name, device_type, platform, user_agent, ip_hint, status, blocked_until, block_reason, registered_at, last_active_at, revoked_at",
      { count: "exact" },
    )
    .order("last_active_at", { ascending: false });

  if (statusFilter !== "all") {
    devicesQuery = devicesQuery.eq("status", statusFilter);
  }
  if (search) {
    const pat = `%${search}%`;
    if (matchedUserIds && matchedUserIds.length > 0) {
      devicesQuery = devicesQuery.or(
        `device_name.ilike.${pat},device_type.ilike.${pat},user_id.in.(${matchedUserIds.slice(0, 200).join(",")})`,
      );
    } else {
      devicesQuery = devicesQuery.or(`device_name.ilike.${pat},device_type.ilike.${pat}`);
    }
  }

  const [settings, devicesRes, statsRes, eventsRes] = await Promise.all([
    getDeviceSettings(),
    devicesQuery.range(from, to),
    admin.from("user_devices").select("user_id, status, blocked_until").limit(10_000),
    includeEvents
      ? admin.from("device_events").select("*").order("created_at", { ascending: false }).limit(80)
      : Promise.resolve({ data: [] }),
  ]);

  const rows = (devicesRes.data ?? []) as UserDeviceRow[];
  const rawEvents = (eventsRes.data ?? []) as DeviceEventRow[];

  // Fetch profiles ONLY for user IDs present in this page + events (never 5,000 unrelated rows)
  const neededUserIds = new Set<string>();
  for (const r of rows) neededUserIds.add(r.user_id);
  for (const ev of rawEvents) {
    if (ev.user_id) neededUserIds.add(ev.user_id);
    if (ev.actor_user_id) neededUserIds.add(ev.actor_user_id);
  }

  const profilesById = new Map<string, { full_name?: string | null; email?: string | null }>();
  if (neededUserIds.size > 0) {
    const { data: profs } = await admin
      .from("profiles")
      .select("id, full_name, email")
      .in("id", [...neededUserIds].slice(0, 400));
    for (const p of (profs ?? []) as Array<{
      id: string;
      full_name?: string | null;
      email?: string | null;
    }>) {
      profilesById.set(p.id, { full_name: p.full_name ?? null, email: p.email ?? null });
    }
  }

  const now = new Date();
  const activeCountByUser = new Map<string, number>();
  let totalActiveDevices = 0;
  let blockedDevices = 0;
  let revokedDevices = 0;

  for (const row of (statsRes.data ?? []) as Array<Pick<UserDeviceRow, "user_id" | "status" | "blocked_until">>) {
    if (row.status === "active") {
      totalActiveDevices += 1;
      activeCountByUser.set(row.user_id, (activeCountByUser.get(row.user_id) ?? 0) + 1);
    } else if (isDeviceCurrentlyBlocked(row, now)) {
      blockedDevices += 1;
    } else if (row.status === "revoked") {
      revokedDevices += 1;
    }
  }

  let usersAtLimit = 0;
  for (const count of activeCountByUser.values()) {
    if (count >= settings.max_devices_per_user) usersAtLimit += 1;
  }

  const devices: AdminDeviceView[] = rows.map((row) => {
    const prof = profilesById.get(row.user_id);
    return {
      id: row.id,
      userId: row.user_id,
      userName: prof?.full_name?.trim() || "Movie Room User",
      userEmail: prof?.email?.trim() || "",
      deviceName: row.device_name,
      deviceType: normalizeDeviceType(row.device_type, row.user_agent),
      platform: row.platform === "android" ? "android" : "web",
      ipHint: row.ip_hint || "",
      status: row.status,
      blockedUntil: row.blocked_until,
      blockReason: row.block_reason,
      registeredAt: row.registered_at,
      lastActiveAt: row.last_active_at,
      revokedAt: row.revoked_at,
    };
  });

  const events = rawEvents.map((ev) => ({
    ...ev,
    userEmail: profilesById.get(ev.user_id)?.email?.trim() || ev.user_id.slice(0, 8),
    actorEmail: ev.actor_user_id
      ? profilesById.get(ev.actor_user_id)?.email?.trim() || ev.actor_user_id.slice(0, 8)
      : "",
  }));

  const paged = buildPaginatedResult(devices, devicesRes.count ?? devices.length, page, pageSize);

  return {
    tablesReady: true,
    setupSql: DEVICE_SETUP_SQL,
    settings,
    stats: {
      totalActiveDevices,
      usersAtLimit,
      blockedDevices,
      revokedDevices,
    },
    devices: paged.items,
    total: paged.total,
    page: paged.page,
    pageSize: paged.pageSize,
    totalPages: paged.totalPages,
    hasNextPage: paged.hasNextPage,
    hasPrevPage: paged.hasPrevPage,
    events,
  };
}

export async function adminManageDeviceServer(params: {
  adminUserId: string;
  deviceRecordId: string;
  action: "remove" | "revoke" | "block" | "unblock";
  blockHours?: number | undefined;
  reason?: string | undefined;
}): Promise<{ ok: true }> {
  await ensureDeviceSchema();
  const admin = await getAdminClient();

  const { data: existing, error } = await admin
    .from("user_devices")
    .select("*")
    .eq("id", params.deviceRecordId)
    .maybeSingle();

  if (error || !existing) {
    throw new Error("Device record not found.");
  }

  const row = existing as UserDeviceRow;
  const now = new Date();
  const nowIso = now.toISOString();

  if (params.action === "remove") {
    await admin.from("user_devices").delete().eq("id", row.id);
    await logDeviceEvent({
      userId: row.user_id,
      deviceRecordId: row.id,
      deviceName: row.device_name,
      deviceType: row.device_type,
      eventType: "removed",
      actorUserId: params.adminUserId,
      details: { reason: params.reason ?? "Admin removed device" },
    });
  } else if (params.action === "revoke") {
    await admin
      .from("user_devices")
      .update({ status: "revoked", revoked_at: nowIso })
      .eq("id", row.id);
    await logDeviceEvent({
      userId: row.user_id,
      deviceRecordId: row.id,
      deviceName: row.device_name,
      deviceType: row.device_type,
      eventType: "revoked",
      actorUserId: params.adminUserId,
      details: { reason: params.reason ?? "Admin revoked session" },
    });
  } else if (params.action === "block") {
    const hours = Math.max(1, Math.min(24 * 365, Math.floor(Number(params.blockHours) || 24)));
    const blockedUntil = new Date(now.getTime() + hours * 60 * 60 * 1000).toISOString();
    await admin
      .from("user_devices")
      .update({
        status: "blocked",
        blocked_until: blockedUntil,
        block_reason: (params.reason ?? "").trim() || `Temporarily blocked for ${hours}h`,
        revoked_at: nowIso,
      })
      .eq("id", row.id);
    await logDeviceEvent({
      userId: row.user_id,
      deviceRecordId: row.id,
      deviceName: row.device_name,
      deviceType: row.device_type,
      eventType: "blocked",
      actorUserId: params.adminUserId,
      details: { block_hours: hours, blocked_until: blockedUntil, reason: params.reason ?? null },
    });
  } else if (params.action === "unblock") {
    await admin
      .from("user_devices")
      .update({ status: "revoked", blocked_until: null, block_reason: null })
      .eq("id", row.id);
    await logDeviceEvent({
      userId: row.user_id,
      deviceRecordId: row.id,
      deviceName: row.device_name,
      deviceType: row.device_type,
      eventType: "unblocked",
      actorUserId: params.adminUserId,
    });
  }

  return { ok: true };
}

export async function updateDeviceLimitSettingServer(
  adminUserId: string,
  maxDevicesPerUser: number,
): Promise<DeviceSettings> {
  const ready = await ensureDeviceSchema();
  if (!ready && !_tablesAvailable) {
    throw new Error("Device management tables are not initialized yet. Run the Device Setup SQL in Supabase SQL Editor.");
  }

  const nextLimit = clampMaxDevices(maxDevicesPerUser);
  const next: DeviceSettings = {
    id: "default",
    max_devices_per_user: nextLimit,
    updated_at: new Date().toISOString(),
  };

  const admin = await getAdminClient();
  const { error } = await admin.from("device_settings").upsert(next, { onConflict: "id" });
  if (error) throw new Error(error.message || "Could not update device limit");

  await logDeviceEvent({
    userId: adminUserId,
    deviceRecordId: null,
    deviceName: "System Settings",
    deviceType: "Browser",
    eventType: "limit_updated",
    actorUserId: adminUserId,
    details: { max_devices_per_user: nextLimit },
  });

  return next;
}
