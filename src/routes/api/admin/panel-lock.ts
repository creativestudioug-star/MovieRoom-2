// Per-visit Admin Panel MFA unlock/lock cookie endpoint.
// Issues an HMAC-signed HttpOnly `ms_admin_panel_unlock` cookie ONLY after verifying a fresh
// Supabase AAL2 JWT containing a recent TOTP `amr` proof (<= 5 min). Clears it whenever the
// admin enters fresh, leaves /admin, refreshes, or closes the tab.
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import {
  clearAdminPanelUnlockCookieHeader,
  createAdminPanelUnlockCookieHeader,
  hasRecentTotpAmr,
} from "@/lib/admin-auth.server";
import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import { createDirectSupabaseFetch } from "@/lib/supabase-config";
import { resolveServerSupabaseConfig } from "@/lib/supabase-url.server";

type VerifiedTokenClaims = {
  userId: string;
  aal: "aal1" | "aal2";
  amr: unknown;
};

function readJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const seg = token.split(".")[1];
    if (!seg) return null;
    return JSON.parse(Buffer.from(seg, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readJwtAlg(token: string): string | null {
  try {
    const seg = token.split(".")[0];
    if (!seg) return null;
    const parsed = JSON.parse(Buffer.from(seg, "base64url").toString("utf8")) as { alg?: unknown };
    return typeof parsed.alg === "string" ? parsed.alg.toUpperCase() : null;
  } catch {
    return null;
  }
}

async function verifyBearerForPanelUnlock(request: Request): Promise<VerifiedTokenClaims | null> {
  const authHeader = request.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token || token.split(".").length !== 3) return null;

  const cfg = resolveServerSupabaseConfig();
  if (!cfg.url || !cfg.publishableKey) {
    const { verifyLocalToken } = await import("@/integrations/supabase/local-store.server");
    const claims = verifyLocalToken(token);
    if (!claims?.sub) return null;
    return {
      userId: claims.sub,
      aal: claims.aal === "aal2" ? "aal2" : "aal1",
      amr: [],
    };
  }

  const verifier = createClient(cfg.url, cfg.publishableKey, {
    global: { fetch: createDirectSupabaseFetch(cfg.publishableKey) },
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
  });

  const alg = readJwtAlg(token);
  if (!alg || !alg.startsWith("HS")) {
    const claimsRes = await verifier.auth.getClaims(token).catch(() => null);
    if (claimsRes && !claimsRes.error && claimsRes.data?.claims?.sub) {
      const c = claimsRes.data.claims;
      if (typeof c.exp === "number" && c.exp * 1000 <= Date.now()) return null;
      return {
        userId: c.sub,
        aal: c.aal === "aal2" ? "aal2" : "aal1",
        amr: c.amr,
      };
    }
  }

  const userRes = await verifier.auth.getUser(token).catch(() => null);
  if (!userRes || userRes.error || !userRes.data?.user?.id) return null;
  const payload = readJwtPayload(token);
  if (typeof payload?.["exp"] === "number" && payload["exp"] * 1000 <= Date.now()) {
    return null;
  }
  return {
    userId: userRes.data.user.id,
    aal: payload?.["aal"] === "aal2" ? "aal2" : "aal1",
    amr: payload?.["amr"],
  };
}

export async function handleAdminPanelLockRequest(request: Request): Promise<Response> {
  const corsHeaders = buildStrictCorsHeaders(request, ["POST", "OPTIONS"]);
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store, no-cache, must-revalidate",
    "CDN-Cache-Control": "no-store",
    Pragma: "no-cache",
    ...corsHeaders,
  };

  let action: "lock" | "unlock" = "lock";
  try {
    const raw = await request.text();
    if (raw.trim()) {
      const parsed = JSON.parse(raw) as { action?: unknown };
      if (parsed.action === "unlock") action = "unlock";
    }
  } catch {
    action = "lock";
  }

  if (action === "lock") {
    return new Response(JSON.stringify({ ok: true, unlocked: false }), {
      status: 200,
      headers: {
        ...baseHeaders,
        "Set-Cookie": clearAdminPanelUnlockCookieHeader(request),
      },
    });
  }

  const verified = await verifyBearerForPanelUnlock(request);
  if (!verified) {
    return new Response(
      JSON.stringify({ ok: false, unlocked: false, error: "Invalid or expired session." }),
      {
        status: 401,
        headers: {
          ...baseHeaders,
          "Set-Cookie": clearAdminPanelUnlockCookieHeader(request),
        },
      },
    );
  }

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data: isAdminFlag, error: roleErr } = await supabaseAdmin.rpc("has_role", {
    _user_id: verified.userId,
    _role: "admin",
  });
  if (roleErr || isAdminFlag !== true) {
    return new Response(
      JSON.stringify({ ok: false, unlocked: false, error: "Admin access required." }),
      {
        status: 403,
        headers: {
          ...baseHeaders,
          "Set-Cookie": clearAdminPanelUnlockCookieHeader(request),
        },
      },
    );
  }

  if (verified.aal !== "aal2" || !hasRecentTotpAmr(verified.amr)) {
    return new Response(
      JSON.stringify({
        ok: false,
        unlocked: false,
        error: "Please enter a fresh 6-digit authenticator code.",
      }),
      {
        status: 403,
        headers: {
          ...baseHeaders,
          "Set-Cookie": clearAdminPanelUnlockCookieHeader(request),
        },
      },
    );
  }

  return new Response(JSON.stringify({ ok: true, unlocked: true }), {
    status: 200,
    headers: {
      ...baseHeaders,
      "Set-Cookie": createAdminPanelUnlockCookieHeader(verified.userId, request),
    },
  });
}

export const Route = createFileRoute("/api/admin/panel-lock")({
  server: {
    handlers: {
      POST: ({ request }) => handleAdminPanelLockRequest(request),
      OPTIONS: ({ request }) => handleAdminPanelLockRequest(request),
    },
  },
});
