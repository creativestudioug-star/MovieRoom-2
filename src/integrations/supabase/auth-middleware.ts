// Server-side Supabase authentication middleware for TanStack Start server functions.
import crypto from "node:crypto";
import { createMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { createClient, type JwtPayload, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./types";
import { createDirectSupabaseFetch } from "@/lib/supabase-config";
import { resolveServerSupabaseConfig } from "@/lib/supabase-url.server";

type CachedAuthVerification = {
  userId: string;
  claims: JwtPayload;
  expiresAtMs: number;
};

const AUTH_CACHE_TTL_MS = 5 * 60_000;
const AUTH_CACHE_MAX_ENTRIES = 500;
const verifiedTokenCache = new Map<string, CachedAuthVerification>();

let cachedVerifierKey: string | null = null;
let cachedVerifierClient: SupabaseClient<Database> | null = null;

function getSharedAuthVerifier(url: string, publishableKey: string): SupabaseClient<Database> {
  const key = `${url}|${publishableKey}`;
  if (cachedVerifierClient && cachedVerifierKey === key) {
    return cachedVerifierClient;
  }
  cachedVerifierKey = key;
  cachedVerifierClient = createClient<Database>(url, publishableKey, {
    global: {
      fetch: createDirectSupabaseFetch(publishableKey),
    },
    auth: {
      storage: undefined,
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  return cachedVerifierClient;
}

function hashTokenKey(url: string, token: string): string {
  return crypto.createHash("sha256").update(`${url}:${token}`).digest("base64url");
}

function readJwtAlg(token: string): string | null {
  try {
    const headerSegment = token.split(".")[0];
    if (!headerSegment) return null;
    const parsed = JSON.parse(Buffer.from(headerSegment, "base64url").toString("utf8")) as {
      alg?: unknown;
    };
    return typeof parsed.alg === "string" ? parsed.alg.toUpperCase() : null;
  } catch {
    return null;
  }
}

function readJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const payloadSegment = token.split(".")[1];
    if (!payloadSegment) return null;
    return JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

function readJwtExpMs(token: string): number | null {
  const parsed = readJwtPayload(token);
  const exp = parsed?.["exp"];
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
}

export function invalidateAuthCacheForUser(userId: string): void {
  for (const [key, entry] of verifiedTokenCache.entries()) {
    if (entry.userId === userId) {
      verifiedTokenCache.delete(key);
    }
  }
}

export function invalidateAuthCacheForToken(url: string, token: string): void {
  verifiedTokenCache.delete(hashTokenKey(url, token));
}

export function clearAllAuthCaches(): void {
  verifiedTokenCache.clear();
}

function getCachedVerification(cacheKey: string): CachedAuthVerification | null {
  const entry = verifiedTokenCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAtMs) {
    verifiedTokenCache.delete(cacheKey);
    return null;
  }
  return entry;
}

function setCachedVerification(cacheKey: string, token: string, userId: string, claims: JwtPayload) {
  const nowMs = Date.now();
  const jwtExpMs = readJwtExpMs(token);
  if (jwtExpMs !== null && jwtExpMs <= nowMs) return;
  const expCap = jwtExpMs ? Math.min(nowMs + AUTH_CACHE_TTL_MS, jwtExpMs - 1_000) : nowMs + AUTH_CACHE_TTL_MS;
  if (expCap <= nowMs + 1_000) return;

  if (verifiedTokenCache.size >= AUTH_CACHE_MAX_ENTRIES) {
    const oldest = verifiedTokenCache.keys().next().value;
    if (oldest !== undefined) verifiedTokenCache.delete(oldest);
  }
  verifiedTokenCache.set(cacheKey, { userId, claims, expiresAtMs: expCap });
}

export const requireSupabaseAuth = createMiddleware({ type: "function" }).server(
  async ({ next }) => {
    const config = resolveServerSupabaseConfig();
    const request = getRequest();

    if (!request?.headers) {
      throw new Error("Unauthorized: No request headers available");
    }

    const authHeader = request.headers.get("authorization");
    if (!authHeader) {
      throw new Error("Unauthorized: No authorization header provided");
    }
    if (!authHeader.startsWith("Bearer ")) {
      throw new Error("Unauthorized: Only Bearer tokens are supported");
    }

    const token = authHeader.slice(7).trim();
    if (!token || token.split(".").length !== 3) {
      throw new Error("Unauthorized: Invalid token");
    }

    // Reject expired tokens immediately before cache or network lookup
    const jwtExpMs = readJwtExpMs(token);
    if (jwtExpMs !== null && jwtExpMs <= Date.now()) {
      throw new Error("Unauthorized: Session expired");
    }

    if (!config.url || !config.publishableKey) {
      const { verifyLocalToken } = await import("./local-store.server");
      const { createLocalSupabaseClient } = await import("./local-client");
      const claims = verifyLocalToken(token);
      if (!claims?.sub) {
        throw new Error("Unauthorized: Invalid or expired session");
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const localClaims: JwtPayload = {
        iss: "moviestream-local",
        sub: claims.sub,
        aud: "authenticated",
        exp: claims.exp ?? nowSec + 3600,
        iat: nowSec,
        role: "authenticated",
        aal: claims.aal ?? "aal1",
        session_id: "local",
        amr: [],
        is_anonymous: false,
        email: claims.email,
      };
      return next({
        context: {
          supabase: createLocalSupabaseClient(token),
          userId: claims.sub,
          claims: localClaims,
        },
      });
    }

    const supabase = createClient<Database>(config.url, config.publishableKey, {
      global: {
        fetch: createDirectSupabaseFetch(config.publishableKey),
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
      auth: {
        storage: undefined,
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const cacheKey = hashTokenKey(config.url, token);
    const cached = getCachedVerification(cacheKey);
    if (cached) {
      return next({
        context: {
          supabase,
          userId: cached.userId,
          claims: cached.claims,
        },
      });
    }

    const verifier = getSharedAuthVerifier(config.url, config.publishableKey);
    // Symmetric HS* JWTs cannot verify against public JWKS — skip getClaims() to avoid a wasted
    // network round-trip on cold Cloudflare Workers isolates while still verifying server-side via getUser().
    const jwtAlg = readJwtAlg(token);
    if (!jwtAlg || !jwtAlg.startsWith("HS")) {
      const claimsRes = await verifier.auth.getClaims(token);
      if (!claimsRes.error && claimsRes.data?.claims?.sub) {
        const claimExp = claimsRes.data.claims.exp;
        if (typeof claimExp === "number" && claimExp * 1000 <= Date.now()) {
          throw new Error("Unauthorized: Session expired");
        }
        setCachedVerification(cacheKey, token, claimsRes.data.claims.sub, claimsRes.data.claims);
        return next({
          context: {
            supabase,
            userId: claimsRes.data.claims.sub,
            claims: claimsRes.data.claims,
          },
        });
      }
    }

    // Server-side verification via Supabase Auth getUser(token) (primary path for HS256 JWTs, fallback for asymmetric).
    const userRes = await verifier.auth.getUser(token);
    if (userRes.error || !userRes.data?.user?.id) {
      throw new Error("Unauthorized: Invalid token");
    }

    const userId = userRes.data.user.id;
    const nowSec = Math.floor(Date.now() / 1000);
    // Token signature was just verified by Supabase Auth getUser(token); safely extract aal/amr/exp claims
    const verifiedPayload = readJwtPayload(token);
    const verifiedAal = verifiedPayload?.["aal"] === "aal2" ? "aal2" : "aal1";
    const verifiedSessionId =
      typeof verifiedPayload?.["session_id"] === "string" ? verifiedPayload["session_id"] : "";
    const verifiedExp =
      typeof verifiedPayload?.["exp"] === "number" ? verifiedPayload["exp"] : nowSec + 3600;
    const verifiedAmr = Array.isArray(verifiedPayload?.["amr"])
      ? (verifiedPayload["amr"] as NonNullable<JwtPayload["amr"]>)
      : [];

    const fallbackClaims: JwtPayload = {
      iss: config.url,
      sub: userId,
      aud: "authenticated",
      exp: verifiedExp,
      iat: nowSec,
      role: userRes.data.user.role ?? "authenticated",
      aal: verifiedAal,
      session_id: verifiedSessionId,
      amr: verifiedAmr,
      is_anonymous: false,
      ...(userRes.data.user.email ? { email: userRes.data.user.email } : {}),
    };

    setCachedVerification(cacheKey, token, userId, fallbackClaims);
    return next({
      context: {
        supabase,
        userId,
        claims: fallbackClaims,
      },
    });
  },
);
