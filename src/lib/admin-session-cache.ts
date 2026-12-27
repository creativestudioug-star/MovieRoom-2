import type { verifyAdminSessionFn } from "@/lib/admin.functions";

export type AdminSessionResult = Awaited<ReturnType<typeof verifyAdminSessionFn>>;

const ADMIN_SESSION_CACHE_TTL_MS = 60_000;

let cachedAdminSession: {
  userId: string;
  data: AdminSessionResult;
  expiresAt: number;
} | null = null;

export function getCachedAdminSession(userId: string): AdminSessionResult | null {
  if (typeof window === "undefined") return null;
  const now = Date.now();
  if (
    cachedAdminSession &&
    cachedAdminSession.userId === userId &&
    cachedAdminSession.expiresAt > now &&
    !cachedAdminSession.data.mfaRequired
  ) {
    return cachedAdminSession.data;
  }
  return null;
}

export function setCachedAdminSession(userId: string, data: AdminSessionResult): void {
  if (typeof window === "undefined") return;
  cachedAdminSession = {
    userId,
    data,
    expiresAt: Date.now() + ADMIN_SESSION_CACHE_TTL_MS,
  };
}

export function clearCachedAdminSession(): void {
  cachedAdminSession = null;
}
