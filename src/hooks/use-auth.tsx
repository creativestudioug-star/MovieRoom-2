import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Session, User } from "@supabase/supabase-js";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { verifyDeviceSessionFn } from "@/lib/devices.functions";
import {
  getMyContentPreferenceFn,
  setMyContentPreferenceFn,
} from "@/lib/content-preference.functions";
import {
  PROVIDER_SCOPED_QUERY_KEYS,
  type ContentPreference,
} from "@/lib/content-preference";
import {
  getSafeSessionSnapshot,
  isSessionUsable,
  verifyAuthenticatedSession,
} from "@/lib/auth-guard";
import {
  getOrCreateWebDeviceId,
  readPendingReferralCode,
  savePendingReferralCode,
} from "@/lib/web-device-id";

export type AuthStatus = "loading" | "authenticated" | "unauthenticated";

type AuthCtx = {
  session: Session | null;
  user: User | null;
  loading: boolean;
  status: AuthStatus;
  error: string | null;
  isAdmin: boolean;
  isAdminLoading: boolean;
  contentPreference: ContentPreference | null;
  contentPreferenceLoading: boolean;
  maintenanceEnabled: boolean;
  setContentPreference: (preference: ContentPreference) => Promise<boolean>;
  refreshAuth: () => Promise<boolean>;
};

const Ctx = createContext<AuthCtx>({
  session: null,
  user: null,
  loading: true,
  status: "loading",
  error: null,
  isAdmin: false,
  isAdminLoading: false,
  contentPreference: null,
  contentPreferenceLoading: false,
  maintenanceEnabled: false,
  setContentPreference: async () => false,
  refreshAuth: async () => false,
});

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const verifyDeviceFn = useServerFn(verifyDeviceSessionFn);
  const getPrefFn = useServerFn(getMyContentPreferenceFn);
  const setPrefFn = useServerFn(setMyContentPreferenceFn);
  const lastVerifiedUserRef = useRef<string | null>(null);

  const refreshAuth = useCallback(async (): Promise<boolean> => {
    try {
      const result = await verifyAuthenticatedSession();
      if (result.authenticated) {
        setSession(result.session);
        setError(null);
        setLoading(false);
        return true;
      }
      setSession(null);
      setError(null);
      setLoading(false);
      return false;
    } catch {
      setSession(null);
      setError("Could not verify your session.");
      setLoading(false);
      return false;
    }
  }, []);

  useEffect(() => {
    let active = true;

    const { data: sub } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (!active) return;
      if (nextSession && isSessionUsable(nextSession)) {
        setSession(nextSession);
        setError(null);
      } else if (!nextSession) {
        setSession(null);
      } else {
        // Expired session emitted from storage — verify/refresh asynchronously without exposing stale user
        setSession(null);
        void verifyAuthenticatedSession().then((res) => {
          if (!active) return;
          setSession(res.authenticated ? res.session : null);
        });
      }
      setLoading(false);
    });

    // Always resolve initial auth state within a bounded timeout so UI never stays stuck loading
    void getSafeSessionSnapshot(3500)
      .then(async (initialSession) => {
        if (!active) return;
        if (!initialSession) {
          setSession(null);
          setLoading(false);
          return;
        }
        if (isSessionUsable(initialSession)) {
          setSession(initialSession);
          setLoading(false);
          return;
        }
        // Stored session is expired — attempt a single clean refresh or silent local cleanup
        const verified = await verifyAuthenticatedSession();
        if (!active) return;
        setSession(verified.authenticated ? verified.session : null);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setSession(null);
        setLoading(false);
      });

    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  const usableSession = isSessionUsable(session) ? session : null;
  const user = usableSession?.user ?? null;
  const userId = user?.id ?? null;
  const userRef = useRef<User | null>(user);
  userRef.current = user;

  // Claim any pending referral code right after email confirmation & enforce remote device logout/block.
  useEffect(() => {
    if (!userId || typeof window === "undefined") {
      lastVerifiedUserRef.current = null;
      return;
    }

    let cancelled = false;
    const currentUser = userRef.current;

    const pendingRef = readPendingReferralCode();
    if (pendingRef) {
      savePendingReferralCode(null);
      const phone =
        typeof currentUser?.user_metadata?.["phone"] === "string"
          ? currentUser.user_metadata["phone"]
          : undefined;
      void import("@/lib/referrals.functions")
        .then(({ claimReferralAtSignupFn }) =>
          claimReferralAtSignupFn({
            data: { referralCode: pendingRef, phone },
          }),
        )
        .catch(() => {});
    }

    const checkSession = async () => {
      // Do not auto-kick while user is actively resolving the 3-device limit screen on /auth
      if (window.location.pathname === "/auth") return;
      try {
        const deviceId = await getOrCreateWebDeviceId();
        const res = await verifyDeviceFn({ data: { deviceId } });
        if (cancelled) return;
        if (
          !res.valid &&
          (res.reason === "revoked" || res.reason === "blocked" || res.reason === "unregistered")
        ) {
          toast.error(res.message || "This device was logged out. Please sign in again.");
          await supabase.auth.signOut({ scope: "local" }).catch(() => {});
        }
      } catch {
        // ignore transient network errors
      }
    };

    if (lastVerifiedUserRef.current !== userId && window.location.pathname !== "/auth") {
      lastVerifiedUserRef.current = userId;
      void checkSession();
    }

    const interval = window.setInterval(checkSession, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [userId, verifyDeviceFn]);

  const {
    data: isAdmin = false,
    isPending: isAdminPending,
    isFetched: isAdminFetched,
  } = useQuery({
    queryKey: ["is-admin", userId],
    enabled: !!userId,
    staleTime: 1000 * 60 * 5,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const { data } = await supabase.rpc("has_role", { _user_id: userId!, _role: "admin" });
      return !!data;
    },
  });

  const isAdminLoading = Boolean(userId) && (isAdminPending || !isAdminFetched);

  const {
    data: contentPreferenceData,
    isPending: isPrefPending,
    isFetched: isPrefFetched,
  } = useQuery({
    queryKey: ["content-preference", userId],
    enabled: !!userId && !(typeof process !== "undefined" && process.env["VITEST"]),
    staleTime: 1000 * 60 * 5,
    refetchOnWindowFocus: false,
    retry: 1,
    queryFn: async () => {
      const res = await getPrefFn();
      return res?.preference ?? null;
    },
  });

  const contentPreference: ContentPreference | null = userId
    ? (contentPreferenceData ?? null)
    : null;
  const contentPreferenceLoading =
    Boolean(userId) &&
    !(typeof process !== "undefined" && process.env["VITEST"]) &&
    (isPrefPending || !isPrefFetched);

  const setContentPreference = useCallback(
    async (preference: ContentPreference): Promise<boolean> => {
      if (!userId) {
        toast.error("Please sign in to choose your catalogue.");
        return false;
      }
      try {
        const res = await setPrefFn({ data: { preference } });
        const saved = res?.preference ?? preference;
        queryClient.setQueryData(["content-preference", userId], saved);
        // Clear all provider-specific cached queries so switching catalogues takes effect immediately without logging out.
        queryClient.removeQueries({
          predicate: (q) => {
            const head = Array.isArray(q.queryKey) ? q.queryKey[0] : null;
            return typeof head === "string" && PROVIDER_SCOPED_QUERY_KEYS.has(head);
          },
        });
        return true;
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Could not save your catalogue preference. Please try again.",
        );
        return false;
      }
    },
    [userId, setPrefFn, queryClient],
  );

  const syncedAdminTokenRef = useRef<string | null>(null);
  const maintenanceKickLockRef = useRef<string | null>(null);
  const [maintenanceEnabled, setMaintenanceEnabled] = useState(false);

  // Sync the server-verified HttpOnly ms_admin_bypass cookie so full-page SSR navigations
  // recognize verified administrators during Maintenance Mode and clear it on sign-out.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof process !== "undefined" && process.env["VITEST"]) return;

    const accessToken = usableSession?.access_token ?? null;
    if (userId && isAdmin && accessToken) {
      if (syncedAdminTokenRef.current === `${userId}:${accessToken}`) return;
      syncedAdminTokenRef.current = `${userId}:${accessToken}`;
      void fetch("/api/maintenance/admin-session", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({}),
      }).catch(() => {
        syncedAdminTokenRef.current = null;
      });
      return;
    }

    if (!loading && (!userId || (!isAdminLoading && !isAdmin))) {
      if (syncedAdminTokenRef.current !== null) {
        syncedAdminTokenRef.current = null;
        void fetch("/api/maintenance/admin-session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clear: true }),
        }).catch(() => {});
      }
    }
  }, [userId, isAdmin, isAdminLoading, loading, usableSession?.access_token]);

  // Monitor live Maintenance Mode status (15s + focus for viewers; throttled 60s without focus spam for verified admins in /admin)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof process !== "undefined" && process.env["VITEST"]) return;
    let active = true;

    const isAdminContext =
      isAdmin &&
      !isAdminLoading &&
      window.location.pathname.startsWith("/admin");

    const checkMaintenance = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 3_000);
      try {
        const res = await fetch("/api/maintenance/status", {
          method: "GET",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: ctrl.signal,
        });
        if (!res.ok || !active) return;
        const data = (await res.json()) as { maintenance_enabled?: boolean };
        if (active && typeof data.maintenance_enabled === "boolean") {
          setMaintenanceEnabled(data.maintenance_enabled);
        }
      } catch {
        // Ignore transient network glitches
      } finally {
        window.clearTimeout(timer);
      }
    };

    // Defer initial background check so it never competes with first paint (SSR already enforces maintenance on document load).
    const initialTimer = window.setTimeout(() => {
      void checkMaintenance();
    }, 2_500);
    const intervalMs = isAdminContext ? 90_000 : 60_000;
    const interval = window.setInterval(() => {
      void checkMaintenance();
    }, intervalMs);
    return () => {
      active = false;
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [isAdmin, isAdminLoading]);

  // Immediately sign out every logged-in non-admin user while Maintenance Mode is active
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof process !== "undefined" && process.env["VITEST"]) return;
    if (!maintenanceEnabled) {
      maintenanceKickLockRef.current = null;
      return;
    }
    if (loading || !userId || isAdminLoading || isAdmin) return;
    if (maintenanceKickLockRef.current === userId) return;

    const accessToken = usableSession?.access_token ?? null;
    maintenanceKickLockRef.current = userId;
    let cancelled = false;

    void (async () => {
      try {
        // Double-verify admin status with the backend before forcing sign-out
        if (accessToken) {
          const verifyRes = await fetch("/api/maintenance/admin-session", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({}),
          }).catch(() => null);
          if (verifyRes?.ok) {
            const verifyJson = (await verifyRes.json().catch(() => null)) as {
              isAdmin?: boolean;
            } | null;
            if (verifyJson?.isAdmin === true) {
              return;
            }
          }
        }
        if (cancelled) return;
        await supabase.auth
          .signOut({ scope: "global" })
          .catch(() => supabase.auth.signOut({ scope: "local" }).catch(() => {}));
        if (cancelled) return;
        setSession(null);
        toast.info("You have been signed out because Movie Stream is currently undergoing maintenance.");
      } catch {
        maintenanceKickLockRef.current = null;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [maintenanceEnabled, loading, userId, isAdminLoading, isAdmin, usableSession?.access_token]);

  const status: AuthStatus = loading
    ? "loading"
    : user
      ? "authenticated"
      : "unauthenticated";

  const value = useMemo<AuthCtx>(
    () => ({
      session: usableSession,
      user,
      loading,
      status,
      error,
      isAdmin: !!user && isAdmin,
      isAdminLoading,
      contentPreference,
      contentPreferenceLoading,
      maintenanceEnabled,
      setContentPreference,
      refreshAuth,
    }),
    [
      usableSession,
      user,
      loading,
      status,
      error,
      isAdmin,
      isAdminLoading,
      contentPreference,
      contentPreferenceLoading,
      maintenanceEnabled,
      setContentPreference,
      refreshAuth,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);

/** Current user's latest subscription (active or not). */
export function useSubscription() {
  const { user } = useAuth();
  return useQuery({
    queryKey: ["subscription", user?.id],
    enabled: !!user,
    staleTime: 1000 * 60 * 2,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const { data, error } = await supabase
        .from("subscriptions")
        .select("*, subscription_plans(name, code)")
        .eq("user_id", user!.id)
        .order("expires_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) {
        const msg = (error.message ?? "").toLowerCase();
        if (
          error.code === "42P01" ||
          error.code === "PGRST205" ||
          msg.includes("schema cache") ||
          msg.includes("does not exist")
        ) {
          return null;
        }
        throw error;
      }
      return data;
    },
  });
}
