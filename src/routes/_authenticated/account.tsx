import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { ArrowRight, CalendarClock, Check, CreditCard, Film, Gift, Globe2, Heart, History, Languages, LogOut, MonitorSmartphone, RefreshCw, Settings, Ticket, Trash2, User } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import {
  HIDE_ALL_PUBLIC_CATALOG,
  MOVIE_SELECT,
  isVisiblePublicCatalogRecord,
  normaliseMovie,
} from "@/lib/catalog";
import { applyCdnImageFallback, toCdnAssetUrl } from "@/lib/cdn";
import { formatDate, formatDateTime, formatUGX } from "@/lib/format";
import { isSubscriptionActive, normaliseUgPhone, remainingDays } from "@/lib/subscription-rules";
import { formatRemainingPromoTime, getSubscriptionStateLabel } from "@/lib/promo-rules";
import { useServerFn } from "@tanstack/react-start";
import { cancelSubscription } from "@/lib/subscription.functions";
import { reconcileMyPendingPayments } from "@/lib/payments.functions";
import { getMyPromoStatusFn } from "@/lib/promo.functions";
import { revokeCurrentDeviceOnLogoutFn } from "@/lib/devices.functions";
import { getOrCreateWebDeviceId } from "@/lib/web-device-id";
import { warmEpisodeStream, warmMovieStream } from "@/lib/stream-warm";
import { PremiumCrown } from "@/components/ms/Premium";
import { PromoRedeemForm } from "@/components/ms/PromoRedeemForm";
import { ReferAndEarnPanel } from "@/components/ms/ReferAndEarnPanel";
import { MyDevicesPanel } from "@/components/ms/MyDevicesPanel";
import { CataloguePreferenceCards } from "@/components/ms/CatalogueSelectionScreen";
import { useAuth, useSubscription } from "@/hooks/use-auth";
import {
  CATALOGUE_PROVIDERS,
  PROVIDER_SCOPED_QUERY_KEYS,
  type ContentPreference,
} from "@/lib/content-preference";
import { withAuthTimeout } from "@/lib/auth-guard";
import { useWatchHistory } from "@/hooks/use-watch-history";
import { clearUserLocalWatchHistory, formatEpisodeCode } from "@/lib/watch-history";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { MovieCard } from "@/components/ms/MovieCard";
import { Poster3DShowcase } from "@/components/ms/PosterCardFrame";
import { PasswordInput } from "@/components/ms/PasswordInput";
import { PageBackButton, Spinner } from "@/components/ms/PageHeader";

const VALID_ACCOUNT_TABS = ["continue", "watchlist", "history", "payments", "referrals", "devices", "settings", "profile"] as const;

export const Route = createFileRoute("/_authenticated/account")({
  validateSearch: (s: Record<string, unknown>): { tab?: string | undefined } => {
    const t = typeof s["tab"] === "string" ? s["tab"] : undefined;
    return { tab: t && (VALID_ACCOUNT_TABS as readonly string[]).includes(t) ? t : undefined };
  },
  head: () => ({ meta: [{ title: "My Account — MovieStream" }, { name: "robots", content: "noindex" }] }),
  component: Account,
});

function StatusBadge({ status }: { status: string }) {
  const v = status === "successful" ? "bg-success/15 text-success" : status === "failed" ? "bg-destructive/15 text-destructive" : "bg-warning/15 text-warning";
  return <span className={`rounded-full px-2 py-0.5 text-xs font-semibold capitalize ${v}`}>{status}</span>;
}

function Account() {
  const { userId } = Route.useRouteContext();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const router = useRouter();
  const qc = useQueryClient();
  const { contentPreference, setContentPreference } = useAuth();
  const [switchingPreference, setSwitchingPreference] = useState<ContentPreference | null>(null);
  const { data: sub } = useSubscription();
  const fetchPromoStatus = useServerFn(getMyPromoStatusFn);
  const promoStatusQuery = useQuery({
    queryKey: ["promo-status", userId],
    queryFn: () => fetchPromoStatus(),
  });
  const promoStatus = promoStatusQuery.data;
  const accountState = promoStatus?.accountState ?? (isSubscriptionActive(sub?.expires_at) ? "active_paid" : sub ? "paid_expired" : "free");
  const activePaid = promoStatus ? promoStatus.accountState === "active_paid" : isSubscriptionActive(sub?.expires_at);
  const activePromo = promoStatus?.accountState === "promotional_active" ? promoStatus.promotionalAccess : null;
  const active = activePaid || Boolean(activePromo);
  const paidSub = promoStatus?.paidSubscription ?? null;
  const daysLeft = activePaid
    ? remainingDays(paidSub?.expiresAt ?? sub?.expires_at ?? new Date())
    : activePromo
      ? remainingDays(activePromo.expiresAt)
      : 0;
  const cancelled = activePaid && Boolean(paidSub?.cancelledAt ?? sub?.cancelled_at);
  const [showPromoBox, setShowPromoBox] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const cancelFn = useServerFn(cancelSubscription);
  const revokeDeviceFn = useServerFn(revokeCurrentDeviceOnLogoutFn);
  const cancel = useMutation({
    mutationFn: () => cancelFn(),
    onSuccess: () => {
      toast.success("Subscription cancelled. You keep access until it expires.");
      void qc.invalidateQueries({ queryKey: ["subscription"] });
      void qc.invalidateQueries({ queryKey: ["promo-status"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const profile = useQuery({
    queryKey: ["profile", userId],
    queryFn: async () => (await supabase.from("profiles").select("*").eq("id", userId).maybeSingle()).data,
  });
  const payments = useQuery({
    queryKey: ["payments", userId],
    queryFn: async () => (await supabase.from("payments").select("*, subscription_plans(name)").eq("user_id", userId).order("created_at", { ascending: false })).data ?? [],
  });
  const reconcileMyPaymentsFn = useServerFn(reconcileMyPendingPayments);
  const autoReconciledRef = useRef(false);
  const syncPayments = useMutation({
    mutationFn: () => reconcileMyPaymentsFn(),
    onSuccess: (res) => {
      if (res.settledSuccessful > 0 || res.subscriptionsActivated > 0 || res.markedFailed > 0) {
        void qc.invalidateQueries({ queryKey: ["payments"] });
        void qc.invalidateQueries({ queryKey: ["subscription"] });
        void qc.invalidateQueries({ queryKey: ["promo-status"] });
        void qc.invalidateQueries({ queryKey: ["viewing-access"] });
        void qc.invalidateQueries({ queryKey: ["stream"] });
        void qc.invalidateQueries({ queryKey: ["stream-ep"] });
      }
      if (res.subscriptionsActivated > 0 || res.settledSuccessful > 0) {
        toast.success("Payment confirmed! Your subscription is now active.");
      } else if (res.checkedPending > 0) {
        toast.info("Payment is still pending confirmation from Mobile Money.");
      } else {
        toast.info("All payments are up to date.");
      }
    },
    onError: (e: Error) => toast.error(e.message || "Could not check payment status"),
  });

  const hasPendingPayment = (payments.data ?? []).some((p) => p.status === "pending");
  useEffect(() => {
    if (!hasPendingPayment || autoReconciledRef.current) return;
    autoReconciledRef.current = true;
    void reconcileMyPaymentsFn()
      .then((res) => {
        if (res.settledSuccessful > 0 || res.subscriptionsActivated > 0 || res.markedFailed > 0) {
          void qc.invalidateQueries({ queryKey: ["payments"] });
          void qc.invalidateQueries({ queryKey: ["subscription"] });
          void qc.invalidateQueries({ queryKey: ["promo-status"] });
          void qc.invalidateQueries({ queryKey: ["viewing-access"] });
          void qc.invalidateQueries({ queryKey: ["stream"] });
          void qc.invalidateQueries({ queryKey: ["stream-ep"] });
        }
        if (res.subscriptionsActivated > 0 || res.settledSuccessful > 0) {
          toast.success("Your pending payment was confirmed and your subscription is now active!");
        }
      })
      .catch(() => {
        // Silent background check; user can still click Verify manually
      });
  }, [hasPendingPayment, reconcileMyPaymentsFn, qc]);
  const history = useQuery({
    queryKey: ["history", userId],
    enabled: !HIDE_ALL_PUBLIC_CATALOG,
    queryFn: async () =>
      (
        (
          await supabase
            .from("watch_history")
            .select(
              `*, movies(${MOVIE_SELECT}), episodes(id, title, episode_number, season_number, series(title, poster_url, yocinema_id))`,
            )
            .eq("user_id", userId)
            .order("updated_at", { ascending: false })
            .limit(50)
        ).data ?? []
      ).filter((r) => {
        if (r.movies) return isVisiblePublicCatalogRecord(r.movies);
        const epSeries = (r.episodes as { series?: { yocinema_id?: string | null } | null } | null)
          ?.series;
        return Boolean(epSeries && isVisiblePublicCatalogRecord(epSeries));
      }),
  });
  const watchlist = useQuery({
    queryKey: ["watchlist", userId],
    enabled: !HIDE_ALL_PUBLIC_CATALOG,
    queryFn: async () =>
      (
        (
          await supabase
            .from("watchlist")
            .select(`movies(${MOVIE_SELECT})`)
            .eq("user_id", userId)
            .order("created_at", { ascending: false })
        ).data ?? []
      )
        .filter((r) => r.movies && isVisiblePublicCatalogRecord(r.movies))
        .map((r) => normaliseMovie(r.movies)),
  });

  const [form, setForm] = useState({ full_name: "", phone: "" });
  useEffect(() => { if (profile.data) setForm({ full_name: profile.data.full_name, phone: profile.data.phone }); }, [profile.data]);
  const saveProfile = useMutation({
    mutationFn: async () => {
      const phone = form.phone ? normaliseUgPhone(form.phone) : "";
      if (phone === null) throw new Error("Enter a valid Ugandan phone number");
      const { error } = await supabase.from("profiles").update({ full_name: form.full_name.trim(), phone, updated_at: new Date().toISOString() }).eq("id", userId);
      if (error) {
        if (error.code === "23505") {
          throw new Error("This phone number is already linked to another account.");
        }
        throw error;
      }
    },
    onSuccess: () => { toast.success("Profile updated"); qc.invalidateQueries({ queryKey: ["profile"] }); },
    onError: (e: Error) => toast.error(e.message),
  });

  async function changePassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (changingPassword) return;
    const formEl = e.currentTarget;
    const f = new FormData(formEl);
    const current = String(f.get("current") ?? "");
    const password = String(f.get("password") ?? "");
    const confirm = String(f.get("confirm") ?? "");
    const fail = (m: string) => { toast.error(m); };
    if (!current) return fail("Enter your current password");
    if (password.length < 8) return fail("Password must be at least 8 characters");
    if (password === current) return fail("New password must be different from your current password");
    if (password !== confirm) return fail("Passwords don't match");

    setChangingPassword(true);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (!accessToken) return fail("Your session has expired. Please sign in again.");

      const res = await fetch("/api/auth", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          action: "change-password",
          currentPassword: current,
          newPassword: password,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        message?: string;
        retryAfterSeconds?: number;
      };
      if (!res.ok) {
        const waitSuffix =
          res.status === 429 && json.retryAfterSeconds
            ? ` Try again in ${Math.ceil(json.retryAfterSeconds / 60)} minute(s).`
            : "";
        return fail((json.error || "Could not update password. Please try again.") + waitSuffix);
      }
      toast.success(json.message || "Password changed. Other active sessions were signed out.");
      formEl.reset();
    } catch (err) {
      fail(err instanceof Error ? err.message : "Could not update password. Please try again.");
    } finally {
      setChangingPassword(false);
    }
  }

  async function handleSwitchCatalogue(nextPref: ContentPreference) {
    if (switchingPreference || nextPref === contentPreference) return;
    setSwitchingPreference(nextPref);
    try {
      const ok = await setContentPreference(nextPref);
      if (ok) {
        const provider = CATALOGUE_PROVIDERS[nextPref];
        await router.invalidate();
        toast.success(
          `Switched to ${provider.title}. Your catalogue, search, and playback are updated.`,
        );
      }
    } finally {
      setSwitchingPreference(null);
    }
  }

  async function logout() {
    try {
      const deviceId = await getOrCreateWebDeviceId();
      await withAuthTimeout(revokeDeviceFn({ data: { deviceId } }).catch(() => null), 2500, null);
    } catch {
      // ignore
    }
    const userKeys = new Set([
      "continue",
      "profile",
      "payments",
      "history",
      "watchlist",
      "watchlist-has",
      "subscription",
      "promo-status",
      "viewing-access",
      "is-admin",
      "content-preference",
      "stream",
      "stream-ep",
      "series-history",
      "my-devices",
      "my-referral-summary",
      ...PROVIDER_SCOPED_QUERY_KEYS,
    ]);
    clearUserLocalWatchHistory(userId ?? null);
    qc.removeQueries({
      predicate: (q) => Array.isArray(q.queryKey) && typeof q.queryKey[0] === "string" && userKeys.has(q.queryKey[0]),
    });
    await withAuthTimeout(supabase.auth.signOut().catch(() => null), 3000, null);
    void navigate({ to: "/auth", replace: true });
  }

  const continueList = (history.data ?? []).filter((h) => h.duration_seconds === 0 || h.position_seconds < h.duration_seconds - 30);

  if (profile.isLoading) return <div className="pt-24"><Spinner /></div>;

  return (
    <div className="mx-auto max-w-6xl px-4 pb-10 pt-22 sm:pt-24 md:px-8 md:pt-28">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3 sm:mb-8 sm:gap-4">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3.5">
          <PageBackButton fallbackTo="/" />
          <div className="min-w-0">
            <p className="text-sm text-muted-foreground">Welcome back</p>
            <h1 className="flex flex-wrap items-center gap-2 break-words text-3xl leading-none sm:gap-3 sm:text-5xl">
              <span className="min-w-0 break-words">{profile.data?.full_name || "My account"}</span>
              {active && <PremiumCrown className="text-2xl sm:text-4xl" />}
            </h1>
          </div>
        </div>
        <Button variant="secondary" onClick={logout}><LogOut /> Log out</Button>
      </div>

      <div className="mb-8 grid gap-4 md:grid-cols-3">
        <div className="min-w-0 rounded-2xl border border-border bg-surface p-4 sm:p-5 md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <CalendarClock className="size-4" /> Subscription &amp; Promotional Access
            </div>
            <Badge
              className={
                accountState === "active_paid"
                  ? cancelled
                    ? "bg-warning/15 text-warning"
                    : "bg-success/15 text-success"
                  : accountState === "promotional_active"
                    ? "bg-primary/15 text-primary"
                    : accountState === "promo_expired" || accountState === "paid_expired"
                      ? "bg-destructive/15 text-destructive"
                      : "bg-muted text-muted-foreground"
              }
            >
              {getSubscriptionStateLabel(accountState)}
            </Badge>
          </div>

          {accountState === "active_paid" && (paidSub || sub) ? (
            <div className="mt-3 space-y-3">
              <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                <span className="font-display text-3xl sm:text-4xl">
                  {paidSub?.planName || sub?.plan_name || (sub?.subscription_plans as { name: string } | null)?.name || "Premium"} plan
                </span>
                <span className="flex items-center gap-1 text-sm text-warning">
                  <PremiumCrown /> Premium
                </span>
              </div>
              <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">Started</dt>
                  <dd>{formatDate(paidSub?.startsAt ?? sub!.starts_at)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Expires</dt>
                  <dd>{formatDate(paidSub?.expiresAt ?? sub!.expires_at)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Days left</dt>
                  <dd className="font-semibold">{daysLeft}</dd>
                </div>
                {cancelled && (
                  <div>
                    <dt className="text-muted-foreground">Cancelled</dt>
                    <dd>{formatDate(paidSub?.cancelledAt ?? sub!.cancelled_at!)}</dd>
                  </div>
                )}
              </dl>
              {cancelled && (
                <p className="rounded-lg bg-warning/10 p-3 text-sm text-warning">
                  Your subscription has been cancelled. You can continue watching premium content for {daysLeft} more {daysLeft === 1 ? "day" : "days"}.
                </p>
              )}
            </div>
          ) : accountState === "promotional_active" && activePromo ? (
            <div className="mt-3 space-y-3">
              <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                <span className="font-display text-3xl sm:text-4xl">Premium Access – Promotional</span>
                <span className="flex items-center gap-1 text-sm text-warning">
                  <PremiumCrown /> Active
                </span>
              </div>
              <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">Promo code</dt>
                  <dd className="font-mono font-semibold uppercase tracking-wider text-primary">
                    {activePromo.promoCode}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Redeemed</dt>
                  <dd>{formatDateTime(activePromo.redeemedAt)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Expires</dt>
                  <dd>{formatDateTime(activePromo.expiresAt)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Remaining time</dt>
                  <dd className="font-semibold text-success">
                    {formatRemainingPromoTime(activePromo.expiresAt)}
                  </dd>
                </div>
              </dl>
            </div>
          ) : accountState === "promo_expired" ? (
            <div className="mt-3 space-y-3">
              <p className="rounded-xl border border-destructive/30 bg-destructive/10 p-3.5 text-sm text-foreground">
                Your promotional access has expired. Subscribe to continue watching premium content.
              </p>
              {promoStatus?.promotionalAccess && (
                <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
                  <div>
                    <dt className="text-muted-foreground">Promo code used</dt>
                    <dd className="font-mono font-semibold uppercase">
                      {promoStatus.promotionalAccess.promoCode}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Redeemed</dt>
                    <dd>{formatDateTime(promoStatus.promotionalAccess.redeemedAt)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Expired</dt>
                    <dd>{formatDateTime(promoStatus.promotionalAccess.expiresAt)}</dd>
                  </div>
                </dl>
              )}
            </div>
          ) : accountState === "paid_expired" && (paidSub || sub) ? (
            <div className="mt-3 space-y-2">
              <p className="font-display text-2xl sm:text-3xl">
                {paidSub?.planName || sub?.plan_name || "Premium"} plan (Expired)
              </p>
              <p className="text-sm text-muted-foreground">
                Expired on {formatDate(paidSub?.expiresAt ?? sub!.expires_at)}. You're on the free plan: 30-minute previews, no downloads.
              </p>
            </div>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">
              You're on the free plan: 30-minute previews, no downloads. Subscribe or redeem an eligible promo code for full premium access.
            </p>
          )}

          {promoStatus?.activeDiscountPromo && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5 text-xs sm:text-sm">
              <span>
                Discount active: <strong className="font-mono">{promoStatus.activeDiscountPromo.promoCode}</strong> ({promoStatus.activeDiscountPromo.discountPercentage}% off your next plan)
              </span>
              <Link to="/plans" className="font-semibold text-primary hover:underline">
                Apply at checkout →
              </Link>
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button asChild variant="hero">
              <Link to="/plans">
                {activePaid ? "Extend plan" : activePromo ? "Upgrade to Paid Plan" : "Subscribe now"}
              </Link>
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setShowPromoBox((v) => !v)}
            >
              <Ticket className="size-4" />
              {showPromoBox ? "Hide Promo Code" : "Redeem Promo Code"}
            </Button>
            {activePaid && !cancelled && (
              <Button
                type="button"
                variant="ghost"
                disabled={cancel.isPending}
                onClick={() => setConfirmCancelOpen(true)}
              >
                Cancel subscription
              </Button>
            )}
          </div>

          {showPromoBox && (
            <div className="mt-4 rounded-xl border border-border bg-background/60 p-4">
              <p className="mb-2.5 text-xs font-medium text-muted-foreground">
                Have an eligible promo code? Enter it below to unlock promotional access or a subscription discount.
              </p>
              <PromoRedeemForm compact onRedeemed={() => setShowPromoBox(false)} />
            </div>
          )}
        </div>
        <div className="min-w-0 rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><User className="size-4" /> Account</div>
          <p className="mt-2 truncate">{profile.data?.email}</p>
          <p className="text-sm text-muted-foreground">{profile.data?.phone || "No phone added"}</p>
          <p className="mt-2 text-xs text-muted-foreground">Member since {profile.data && formatDate(profile.data.created_at)}</p>
          {contentPreference && (
            <div className="mt-4 border-t border-border/80 pt-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Active Catalogue
              </p>
              <div className="mt-1 flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground">
                  {contentPreference === "translated" ? (
                    <Languages className="size-4 text-primary" />
                  ) : (
                    <Globe2 className="size-4 text-primary" />
                  )}
                  {CATALOGUE_PROVIDERS[contentPreference].title}
                </span>
                <Link
                  to="/account"
                  search={{ tab: "settings" }}
                  className="text-xs font-semibold text-primary hover:underline"
                >
                  Change
                </Link>
              </div>
            </div>
          )}
        </div>
      </div>

      <Tabs defaultValue={search.tab ?? "continue"} key={search.tab ?? "default"}>
        <TabsList className="scrollbar-none mb-6 flex h-auto w-full flex-nowrap justify-start gap-1 overflow-x-auto p-1 sm:flex-wrap">
          <TabsTrigger value="continue" className="min-h-[40px] shrink-0"><Film className="mr-1.5 size-4" />Continue watching</TabsTrigger>
          <TabsTrigger value="watchlist" className="min-h-[40px] shrink-0"><Heart className="mr-1.5 size-4" />Watchlist</TabsTrigger>
          <TabsTrigger value="history" className="min-h-[40px] shrink-0"><History className="mr-1.5 size-4" />History</TabsTrigger>
          <TabsTrigger value="payments" className="min-h-[40px] shrink-0"><CreditCard className="mr-1.5 size-4" />Payments</TabsTrigger>
          <TabsTrigger value="referrals" className="min-h-[40px] shrink-0"><Gift className="mr-1.5 size-4" />Refer &amp; Earn</TabsTrigger>
          <TabsTrigger value="devices" className="min-h-[40px] shrink-0"><MonitorSmartphone className="mr-1.5 size-4" />My Devices</TabsTrigger>
          <TabsTrigger value="settings" className="min-h-[40px] shrink-0"><Settings className="mr-1.5 size-4" />Settings</TabsTrigger>
          <TabsTrigger value="profile" className="min-h-[40px] shrink-0"><User className="mr-1.5 size-4" />Profile</TabsTrigger>
        </TabsList>

        <TabsContent value="continue">
          {continueList.length === 0 ? <Empty text="Nothing in progress. Start a movie and it'll appear here." /> : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {continueList.map((h) => {
                const pct = h.duration_seconds ? Math.round((h.position_seconds / h.duration_seconds) * 100) : 0;
                const m = h.movies ? normaliseMovie(h.movies) : null;
                const ep = h.episodes;
                const title = m?.title ?? `${ep?.series?.title} · E${ep?.episode_number}`;
                const img = m?.backdrop_url ?? ep?.series?.poster_url;
                const inner = (
                  <>
                    <Poster3DShowcase
                      cardClassName="aspect-video w-full rounded-lg"
                      maxRotateX={4.5}
                      maxRotateY={6}
                      maxParallax={3}
                    >
                      {img && (
                        <img
                          src={toCdnAssetUrl(img)}
                          alt=""
                          draggable={false}
                          className="ms-poster-media pointer-events-none size-full select-none object-cover"
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          onError={(e) => {
                            applyCdnImageFallback(e.currentTarget);
                          }}
                        />
                      )}
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-foreground/20"><div className="h-full bg-primary" style={{ width: `${pct}%` }} /></div>
                    </Poster3DShowcase>
                    <p className="mt-2 font-semibold">{title}</p>
                    <p className="text-xs text-muted-foreground">{pct}% watched</p>
                  </>
                );
                return m ? (
                  <Link
                    key={h.id}
                    to="/watch/$slug"
                    params={{ slug: m.slug }}
                    draggable={false}
                    onPointerEnter={() => warmMovieStream(m.id)}
                    onFocus={() => warmMovieStream(m.id)}
                    onTouchStart={() => warmMovieStream(m.id)}
                    className="block rounded-xl p-2 hover:bg-surface"
                  >
                    {inner}
                  </Link>
                ) : ep ? (
                  <Link
                    key={h.id}
                    to="/watch/episode/$id"
                    params={{ id: ep.id }}
                    draggable={false}
                    onPointerEnter={() => warmEpisodeStream(ep.id)}
                    onFocus={() => warmEpisodeStream(ep.id)}
                    onTouchStart={() => warmEpisodeStream(ep.id)}
                    className="block rounded-xl p-2 hover:bg-surface"
                  >
                    {inner}
                  </Link>
                ) : null;
              })}
            </div>
          )}
        </TabsContent>

        <TabsContent value="watchlist">
          {(watchlist.data ?? []).length === 0 ? <Empty text="Your watchlist is empty. Tap “My list” on any movie to save it." /> : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 md:grid-cols-4 lg:grid-cols-5">{watchlist.data!.map((m) => <MovieCard key={m.id} movie={m} />)}</div>
          )}
        </TabsContent>

        <TabsContent value="history">
          <WatchHistoryTabPanel />
        </TabsContent>

        <TabsContent value="payments">
          {(payments.data ?? []).length === 0 ? <Empty text="No payments yet." /> : (
            <div className="space-y-3">
              {hasPendingPayment && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm">
                  <span>
                    Have you already approved a Mobile Money prompt on your phone? Click to check status now.
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={syncPayments.isPending}
                    onClick={() => syncPayments.mutate()}
                  >
                    <RefreshCw className={`size-3.5 ${syncPayments.isPending ? "animate-spin" : ""}`} />
                    {syncPayments.isPending ? "Checking…" : "Check payment status"}
                  </Button>
                </div>
              )}
              <div className="overflow-x-auto rounded-xl border border-border">
                <table className="w-full min-w-[580px] text-sm">
                  <thead className="bg-surface text-left text-muted-foreground"><tr><th className="p-3">Date</th><th className="p-3">Plan</th><th className="p-3">Amount</th><th className="p-3">Phone</th><th className="p-3">Reference</th><th className="p-3">Status</th></tr></thead>
                  <tbody>
                    {payments.data!.map((p) => (
                      <tr key={p.id} className="border-t border-border">
                        <td className="whitespace-nowrap p-3">{formatDateTime(p.created_at)}</td>
                        <td className="whitespace-nowrap p-3">{(p.subscription_plans as { name: string } | null)?.name}</td>
                        <td className="whitespace-nowrap p-3">{formatUGX(p.amount_ugx)}</td>
                        <td className="whitespace-nowrap p-3">{p.phone}</td>
                        <td className="p-3 font-mono text-xs">{p.reference.slice(0, 8)}</td>
                        <td className="p-3"><StatusBadge status={p.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </TabsContent>

        <TabsContent value="referrals">
          <ReferAndEarnPanel />
        </TabsContent>

        <TabsContent value="devices">
          <MyDevicesPanel onCurrentDeviceRemoved={() => { void logout(); }} />
        </TabsContent>

        <TabsContent value="settings">
          <div className="space-y-5 rounded-2xl border border-border bg-surface p-4 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="font-display text-2xl tracking-wide sm:text-3xl">
                  Catalogue Preference
                </h2>
                <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
                  Choose which MovieStream catalogue powers your home screen, search, categories, recommendations, and playback. Switching updates immediately without logging you out.
                </p>
              </div>
              <Button asChild variant="outline" size="sm">
                <Link to="/">
                  Open Home <ArrowRight className="ml-1.5 size-4" />
                </Link>
              </Button>
            </div>

            <CataloguePreferenceCards
              compact
              selected={contentPreference}
              busyPreference={switchingPreference}
              onSelect={handleSwitchCatalogue}
            />
          </div>
        </TabsContent>

        <TabsContent value="profile">
          <div className="grid gap-5 sm:gap-6 md:grid-cols-2">
            <form onSubmit={(e) => { e.preventDefault(); saveProfile.mutate(); }} className="space-y-4 rounded-2xl border border-border bg-surface p-4 sm:p-6">
              <h2 className="text-2xl sm:text-3xl">Profile</h2>
              <div className="space-y-1.5"><Label htmlFor="fn">Full name</Label><Input id="fn" value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} className="h-11 bg-background text-base sm:text-sm" /></div>
              <div className="space-y-1.5"><Label htmlFor="ph">Phone number</Label><Input id="ph" type="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="h-11 bg-background text-base sm:text-sm" /></div>
              <Button type="submit" variant="hero" className="w-full sm:w-auto" disabled={saveProfile.isPending}>Save changes</Button>
            </form>
            <form onSubmit={changePassword} className="space-y-4 rounded-2xl border border-border bg-surface p-4 sm:p-6">
              <h2 className="text-2xl sm:text-3xl">Change password</h2>
              <div className="space-y-1.5"><Label htmlFor="cur">Current password</Label><PasswordInput id="cur" name="current" required /></div>
              <div className="space-y-1.5"><Label htmlFor="np">New password</Label><PasswordInput id="np" name="password" required minLength={8} /></div>
              <div className="space-y-1.5"><Label htmlFor="cp">Confirm new password</Label><PasswordInput id="cp" name="confirm" required minLength={8} /></div>
              <Button type="submit" variant="hero" className="w-full sm:w-auto" disabled={changingPassword}>
                {changingPassword ? "Updating…" : "Update password"}
              </Button>
            </form>
          </div>
        </TabsContent>
      </Tabs>

      <AlertDialog open={confirmCancelOpen} onOpenChange={setConfirmCancelOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel your subscription?</AlertDialogTitle>
            <AlertDialogDescription>
              You will keep full premium access until your current billing period expires.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancel.isPending}>Keep plan</AlertDialogCancel>
            <AlertDialogAction
              disabled={cancel.isPending}
              onClick={() => {
                setConfirmCancelOpen(false);
                cancel.mutate();
              }}
            >
              Cancel subscription
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="rounded-xl border border-dashed border-border p-10 text-center text-muted-foreground">{text}</p>;
}

function WatchHistoryTabPanel() {
  const { recentlyWatched, removeFromHistory, clearAllHistory } = useWatchHistory({ catalog: "all" });
  const [clearOpen, setClearOpen] = useState(false);

  if (recentlyWatched.length === 0) {
    return <Empty text="No watch history yet." />;
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {recentlyWatched.length} {recentlyWatched.length === 1 ? "title" : "titles"}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setClearOpen(true)}
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          <Trash2 className="mr-1.5 size-3.5" />
          Clear all
        </Button>
      </div>

      <ul className="divide-y divide-border rounded-xl border border-border bg-surface/40">
        {recentlyWatched.map((item) => {
          const epCode = formatEpisodeCode(item.seasonNumber, item.episodeNumber);
          const displayTitle =
            item.mediaType === "episode"
              ? `${item.seriesTitle || item.title}${epCode ? ` — ${epCode}` : ""}${item.episodeTitle ? ` · ${item.episodeTitle}` : ""}`
              : item.title;
          const dateLabel = formatDateTime(item.lastWatchedAt || new Date(item.updatedAtMs).toISOString());
          return (
            <li
              key={item.itemKey}
              className="flex flex-col gap-2 p-3.5 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:p-4"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <Link
                  to={item.detailUrl as never}
                  className="block truncate font-medium text-foreground transition-colors hover:text-primary"
                >
                  {displayTitle}
                </Link>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>{dateLabel}</span>
                  {item.completed ? (
                    <span className="inline-flex items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                      <Check className="size-3 stroke-[3]" /> Watched
                    </span>
                  ) : item.progressPercent > 0 ? (
                    <span className="tabular-nums">{item.progressPercent}% watched</span>
                  ) : null}
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Remove ${displayTitle} from watch history`}
                onClick={() => {
                  void removeFromHistory(item.itemKey);
                  toast.success("Removed from watch history");
                }}
                className="self-end text-muted-foreground hover:text-destructive sm:self-center"
              >
                <Trash2 className="mr-1.5 size-3.5" />
                Remove
              </Button>
            </li>
          );
        })}
      </ul>

      <AlertDialog open={clearOpen} onOpenChange={setClearOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear all watch history?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes every watched movie and episode from your history and Continue Watching row across your devices.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setClearOpen(false);
                void clearAllHistory();
                toast.success("Watch history cleared");
              }}
            >
              Clear all
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

