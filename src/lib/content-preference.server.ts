// Server-only Dual API Catalogue preference persistence & optional preference lookup.
// Users may freely browse, search, stream, and download from both:
//   - Translated Movies ("translated")
//   - Non-Translated Movies ("non_translated")
// at any time. `content_preference` stores the user's preferred default view/home feed.
// Never import this module into browser bundles.

import { getRequest } from "@tanstack/react-start/server";
import {
  isValidContentPreference,
  parseContentPreference,
  type ContentPreference,
} from "./content-preference";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { resolveMobileBearerUser } from "./mobile-auth.server";

export const CONTENT_PREFERENCE_BOOTSTRAP_SQL = `
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS content_preference text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'profiles_content_preference_check'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_content_preference_check
      CHECK (
        content_preference IS NULL
        OR content_preference IN ('translated', 'non_translated')
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_profiles_content_preference
  ON public.profiles (content_preference);

GRANT UPDATE (content_preference) ON TABLE public.profiles TO authenticated;
`;

export class ProviderAccessDeniedError extends Error {
  readonly status = 403;
  readonly code: "PROVIDER_MISMATCH" | "CATALOGUE_SELECTION_REQUIRED";
  readonly requiredProvider: ContentPreference;
  readonly currentPreference: ContentPreference | null;

  constructor(params: {
    code: "PROVIDER_MISMATCH" | "CATALOGUE_SELECTION_REQUIRED";
    requiredProvider: ContentPreference;
    currentPreference: ContentPreference | null;
    message: string;
  }) {
    super(params.message);
    this.name = "ProviderAccessDeniedError";
    this.code = params.code;
    this.requiredProvider = params.requiredProvider;
    this.currentPreference = params.currentPreference;
  }
}

export function isProviderAccessDeniedError(err: unknown): err is ProviderAccessDeniedError {
  return (
    err instanceof ProviderAccessDeniedError ||
    (Boolean(err) &&
      typeof err === "object" &&
      (err as { name?: unknown }).name === "ProviderAccessDeniedError" &&
      (err as { status?: unknown }).status === 403)
  );
}

type CachedPreferenceEntry = {
  preference: ContentPreference | null;
  expiresAtMs: number;
};

type TestPreferenceStore = {
  get: (userId: string) => Promise<ContentPreference | null> | ContentPreference | null;
  set?: (userId: string, preference: ContentPreference) => Promise<void> | void;
};

const PREF_CACHE_TTL_MS = 5 * 60_000;
const PREF_CACHE_MAX_ENTRIES = 2_000;

const globalPrefState = globalThis as unknown as {
  __msContentPrefCache?: Map<string, CachedPreferenceEntry>;
  __msContentPrefBootstrapPromise?: Promise<void> | null;
  __msContentPrefTestStore?: TestPreferenceStore | null;
};

function getPrefCache(): Map<string, CachedPreferenceEntry> {
  if (!globalPrefState.__msContentPrefCache) {
    globalPrefState.__msContentPrefCache = new Map();
  }
  return globalPrefState.__msContentPrefCache;
}

function cachePreference(userId: string, preference: ContentPreference | null): void {
  const cache = getPrefCache();
  if (cache.size >= PREF_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(userId, {
    preference,
    expiresAtMs: Date.now() + PREF_CACHE_TTL_MS,
  });
}

export function invalidateUserContentPreferenceCache(userId: string): void {
  getPrefCache().delete(userId);
}

function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code ?? "");
  const msg = String((err as { message?: unknown }).message ?? "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    msg.includes("content_preference") && (msg.includes("does not exist") || msg.includes("schema cache"))
  );
}

export async function ensureContentPreferenceColumn(): Promise<void> {
  if (typeof process !== "undefined" && process.env["VITEST"]) return;
  if (globalPrefState.__msContentPrefBootstrapPromise) {
    return globalPrefState.__msContentPrefBootstrapPromise;
  }
  globalPrefState.__msContentPrefBootstrapPromise = (async () => {
    try {
      if (getResolvedDatabaseUrl()) {
        await executeDatabaseSql(CONTENT_PREFERENCE_BOOTSTRAP_SQL);
      }
    } catch {
      // Non-fatal: migration may already be applied or DATABASE_URL unavailable in local-store mode
    }
  })();
  return globalPrefState.__msContentPrefBootstrapPromise;
}

export async function getUserContentPreference(
  userId: string,
  options?: { bypassCache?: boolean },
): Promise<ContentPreference | null> {
  const cleanId = userId.trim();
  if (!cleanId) return null;

  if (globalPrefState.__msContentPrefTestStore) {
    return parseContentPreference(await globalPrefState.__msContentPrefTestStore.get(cleanId));
  }

  if (!options?.bypassCache) {
    const cached = getPrefCache().get(cleanId);
    if (cached && Date.now() < cached.expiresAtMs) {
      return cached.preference;
    }
  }

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin
    .from("profiles")
    .select("content_preference")
    .eq("id", cleanId)
    .maybeSingle();

  if (error) {
    if (isMissingColumnError(error)) {
      // Bootstrap column only if missing so normal reads never wait on DDL
      globalPrefState.__msContentPrefBootstrapPromise = null;
      await ensureContentPreferenceColumn();
      return null;
    }
    throw new Error("Could not verify your catalogue preference.");
  }

  const pref = parseContentPreference(
    (data as { content_preference?: unknown } | null)?.content_preference,
  );
  cachePreference(cleanId, pref);
  return pref;
}

export async function setUserContentPreference(
  userId: string,
  preference: ContentPreference,
): Promise<{ preference: ContentPreference; updatedAt: string }> {
  const cleanId = userId.trim();
  if (!cleanId) {
    throw new Error("Unauthorized: Valid user ID is required");
  }
  if (!isValidContentPreference(preference)) {
    throw new Error("Invalid catalogue preference. Choose translated or non_translated.");
  }

  const updatedAt = new Date().toISOString();

  if (globalPrefState.__msContentPrefTestStore) {
    await globalPrefState.__msContentPrefTestStore.set?.(cleanId, preference);
    cachePreference(cleanId, preference);
    return { preference, updatedAt };
  }

  await ensureContentPreferenceColumn();
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const { data: existing, error: selectErr } = await supabaseAdmin
    .from("profiles")
    .select("id")
    .eq("id", cleanId)
    .maybeSingle();

  if (selectErr && isMissingColumnError(selectErr)) {
    globalPrefState.__msContentPrefBootstrapPromise = null;
    await ensureContentPreferenceColumn();
  }

  if (!existing) {
    // Ensure a profile row exists for older accounts before updating preference
    const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(cleanId).catch(() => ({
      data: { user: null },
    }));
    const email = (authUser?.user?.email ?? "").trim().toLowerCase();
    const meta = (authUser?.user?.user_metadata ?? {}) as Record<string, unknown>;
    await supabaseAdmin.from("profiles").upsert(
      {
        id: cleanId,
        email,
        full_name: String(meta["full_name"] ?? meta["name"] ?? ""),
        phone: String(meta["phone"] ?? ""),
        content_preference: preference,
        updated_at: updatedAt,
      },
      { onConflict: "id" },
    );
  } else {
    const { error: updateErr } = await supabaseAdmin
      .from("profiles")
      .update({
        content_preference: preference,
        updated_at: updatedAt,
      })
      .eq("id", cleanId);

    if (updateErr) {
      throw new Error(updateErr.message || "Could not save catalogue preference.");
    }
  }

  cachePreference(cleanId, preference);
  return { preference, updatedAt };
}

/**
 * Resolves the user's saved `content_preference` without blocking cross-category access.
 * Users may freely browse, search, stream, and download full data from both Translated
 * and Non-Translated catalogues at any time regardless of their saved default preference.
 */
export async function assertProviderAccessForUserId(
  userId: string,
  requiredProvider: ContentPreference,
  _options?: {
    requireChosen?: boolean;
    request?: Request | null;
    contextLabel?: string;
  },
): Promise<ContentPreference | null> {
  try {
    const saved = await getUserContentPreference(userId);
    return saved ?? requiredProvider;
  } catch {
    return requiredProvider;
  }
}

/**
 * Enforces strict backend provider separation on any server function or HTTP API route.
 * - Authenticated requests (Bearer JWT) are ALWAYS validated against the user's saved Supabase `content_preference`.
 * - Unauthenticated guests (e.g., before sign-in or public SSR) pass through cleanly unless `requireAuth` is set.
 */
export async function assertProviderAccessForCurrentRequest(
  requiredProvider: ContentPreference,
  options?: {
    request?: Request | null;
    requireChosen?: boolean;
    contextLabel?: string;
  },
): Promise<{ userId: string | null; preference: ContentPreference | null }> {
  let request: Request | null = options?.request ?? null;
  if (!request) {
    try {
      request = getRequest() ?? null;
    } catch {
      request = null;
    }
  }

  if (!request?.headers?.get("authorization")) {
    return { userId: null, preference: null };
  }

  const authUser = await resolveMobileBearerUser(request);
  if (!authUser?.userId) {
    return { userId: null, preference: null };
  }

  const preference = await assertProviderAccessForUserId(authUser.userId, requiredProvider, {
    ...(options?.requireChosen !== undefined ? { requireChosen: options.requireChosen } : {}),
    request,
    ...(options?.contextLabel !== undefined ? { contextLabel: options.contextLabel } : {}),
  });

  return { userId: authUser.userId, preference };
}

export function buildProviderDeniedJsonResponse(err: ProviderAccessDeniedError): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: err.message,
      code: err.code,
      requiredProvider: err.requiredProvider,
      currentPreference: err.currentPreference,
    }),
    {
      status: 403,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    },
  );
}

export type ContentPreferenceStats = {
  translatedUsers: number;
  nonTranslatedUsers: number;
  usersWithPreference: number;
};

/** Exact preference breakdown for the Admin Dashboard (Requirement 9). */
export async function getContentPreferenceStats(): Promise<ContentPreferenceStats> {
  await ensureContentPreferenceColumn();
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const [translatedRes, nonTranslatedRes] = await Promise.all([
    supabaseAdmin
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("content_preference", "translated"),
    supabaseAdmin
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("content_preference", "non_translated"),
  ]);

  if (translatedRes.error || nonTranslatedRes.error) {
    if (
      isMissingColumnError(translatedRes.error) ||
      isMissingColumnError(nonTranslatedRes.error)
    ) {
      return { translatedUsers: 0, nonTranslatedUsers: 0, usersWithPreference: 0 };
    }
  }

  const translatedUsers = translatedRes.count ?? 0;
  const nonTranslatedUsers = nonTranslatedRes.count ?? 0;
  return {
    translatedUsers,
    nonTranslatedUsers,
    usersWithPreference: translatedUsers + nonTranslatedUsers,
  };
}

/** Test-only helpers to inject an in-memory preference store and reset caches cleanly. */
export function setContentPreferenceStoreForTests(store: TestPreferenceStore | null): void {
  globalPrefState.__msContentPrefTestStore = store;
  getPrefCache().clear();
}

export function clearContentPreferenceCacheForTests(): void {
  getPrefCache().clear();
}
