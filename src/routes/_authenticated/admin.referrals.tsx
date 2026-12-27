import { createFileRoute } from "@tanstack/react-router";
import { memo, useEffect, useState, type FormEvent } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import {
  Award,
  CheckCircle2,
  ClipboardCopy,
  Database,
  Gift,
  History,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  TrendingUp,
  Users,
  Wallet,
} from "lucide-react";
import {
  adminUpdateReferralRewardFn,
  adminUpdateWithdrawalFn,
  getAdminReferralsDataFn,
  getAdminReferralTransactionsFn,
  getAdminReferralWithdrawalsFn,
  syncReferralSchemaFn,
  updateReferralSettingsFn,
} from "@/lib/referrals.functions";
import type { AdminReferralsDashboardData, AdminWithdrawalView } from "@/lib/referrals.server";
import { formatDate, formatDateTime, formatUGX } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Spinner } from "@/components/ms/PageHeader";
import { AdminPagination } from "@/components/ms/admin/AdminPagination";
import { useDebouncedValue } from "@/hooks/use-debounced-value";

export const Route = createFileRoute("/_authenticated/admin/referrals")({
  head: () => ({ meta: [{ title: "Referral Management — Admin — MovieStream" }] }),
  component: AdminReferralsPage,
});

function AdminReferralsPage() {
  const qc = useQueryClient();
  const loadData = useServerFn(getAdminReferralsDataFn);
  const loadTransactions = useServerFn(getAdminReferralTransactionsFn);
  const loadWithdrawals = useServerFn(getAdminReferralWithdrawalsFn);
  const syncSchemaFn = useServerFn(syncReferralSchemaFn);
  const saveSettingsFn = useServerFn(updateReferralSettingsFn);
  const updateRewardFn = useServerFn(adminUpdateReferralRewardFn);
  const updateWithdrawalFn = useServerFn(adminUpdateWithdrawalFn);

  const [activeTab, setActiveTab] = useState("analytics");

  const query = useQuery<AdminReferralsDashboardData>({
    queryKey: ["admin-referrals"],
    queryFn: () => loadData({ data: { includeLists: false } }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  // Settings form state
  const [isEnabled, setIsEnabled] = useState(true);
  const [rewardAmount, setRewardAmount] = useState("500");
  const [minimumWithdrawal, setMinimumWithdrawal] = useState("2000");
  const [withdrawalsEnabled, setWithdrawalsEnabled] = useState(true);
  const [firstSubOnly, setFirstSubOnly] = useState(true);
  const [manualReview, setManualReview] = useState(false);
  const [qualifyingPlans, setQualifyingPlans] = useState<string[]>([]);
  const [campaignStart, setCampaignStart] = useState("");
  const [campaignEnd, setCampaignEnd] = useState("");

  // Paginated filters — Transactions
  const [txSearch, setTxSearch] = useState("");
  const debouncedTxSearch = useDebouncedValue(txSearch, 250);
  const [txStatus, setTxStatus] = useState<"all" | "pending" | "approved" | "rejected" | "reversed">("all");
  const [txFromDate, setTxFromDate] = useState("");
  const [txPage, setTxPage] = useState(1);
  const [txPageSize, setTxPageSize] = useState(25);

  // Paginated filters — Withdrawals
  const [withdrawalFilter, setWithdrawalFilter] = useState<
    "all" | "pending" | "approved" | "processing" | "paid" | "rejected"
  >("all");
  const [wdSearch, setWdSearch] = useState("");
  const debouncedWdSearch = useDebouncedValue(wdSearch, 250);
  const [wdPage, setWdPage] = useState(1);
  const [wdPageSize, setWdPageSize] = useState(25);

  const txQuery = useQuery({
    queryKey: ["admin-referrals-tx", txPage, txPageSize, txStatus, debouncedTxSearch, txFromDate],
    queryFn: () =>
      loadTransactions({
        data: {
          page: txPage,
          pageSize: txPageSize,
          status: txStatus,
          search: debouncedTxSearch || undefined,
          fromDate: txFromDate || undefined,
        },
      }),
    enabled: Boolean(query.data?.tablesReady) && activeTab === "transactions",
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const wdQuery = useQuery({
    queryKey: ["admin-referrals-wd", wdPage, wdPageSize, withdrawalFilter, debouncedWdSearch],
    queryFn: () =>
      loadWithdrawals({
        data: {
          page: wdPage,
          pageSize: wdPageSize,
          status: withdrawalFilter,
          search: debouncedWdSearch || undefined,
        },
      }),
    enabled: Boolean(query.data?.tablesReady) && activeTab === "withdrawals",
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  // Inline withdrawal payout modal state
  const [activeWithdrawal, setActiveWithdrawal] = useState<AdminWithdrawalView | null>(null);
  const [momoReference, setMomoReference] = useState("");
  const [adminNotes, setAdminNotes] = useState("");

  // Inline reward reversal modal state
  const [reverseRewardId, setReverseRewardId] = useState<string | null>(null);
  const [reverseReason, setReverseReason] = useState("");

  useEffect(() => {
    if (!query.data?.settings) return;
    const s = query.data.settings;
    setIsEnabled(s.is_enabled);
    setRewardAmount(String(s.reward_amount));
    setMinimumWithdrawal(String(s.minimum_withdrawal));
    setWithdrawalsEnabled(s.withdrawals_enabled);
    setFirstSubOnly(s.first_subscription_only);
    setManualReview(s.manual_review_required);
    setQualifyingPlans(s.qualifying_subscription_plans ?? []);
    setCampaignStart(s.campaign_start_date ? s.campaign_start_date.slice(0, 10) : "");
    setCampaignEnd(s.campaign_end_date ? s.campaign_end_date.slice(0, 10) : "");
  }, [query.data?.settings]);

  const invalidateAllReferrals = () => {
    void qc.invalidateQueries({ queryKey: ["admin-referrals"] });
    void qc.invalidateQueries({ queryKey: ["admin-referrals-tx"] });
    void qc.invalidateQueries({ queryKey: ["admin-referrals-wd"] });
  };

  const saveSettings = useMutation({
    mutationFn: () =>
      saveSettingsFn({
        data: {
          is_enabled: isEnabled,
          reward_amount: Math.max(0, Math.floor(Number(rewardAmount) || 0)),
          currency: "UGX",
          minimum_withdrawal: Math.max(0, Math.floor(Number(minimumWithdrawal) || 0)),
          withdrawals_enabled: withdrawalsEnabled,
          qualifying_subscription_plans: qualifyingPlans,
          first_subscription_only: firstSubOnly,
          manual_review_required: manualReview,
          campaign_start_date: campaignStart ? `${campaignStart}T00:00:00.000Z` : null,
          campaign_end_date: campaignEnd ? `${campaignEnd}T23:59:59.999Z` : null,
        },
      }),
    onSuccess: () => {
      toast.success("Referral settings saved! Changes apply immediately on Website and Android.");
      invalidateAllReferrals();
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const rewardMutation = useMutation({
    mutationFn: (vars: { rewardId: string; action: "approve" | "reject" | "reverse"; reason?: string }) =>
      updateRewardFn({ data: vars }),
    onSuccess: () => {
      toast.success("Referral reward updated and logged.");
      setReverseRewardId(null);
      setReverseReason("");
      invalidateAllReferrals();
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const syncSchemaMutation = useMutation({
    mutationFn: () => syncSchemaFn(),
    onSuccess: (res) => {
      if (res.tablesReady) {
        toast.success(
          res.method === "already-synced"
            ? "Referral tables verified and ready in Supabase!"
            : "Referral SQL synced and Supabase schema cache reloaded!",
        );
      } else {
        toast.error(
          res.syncError ||
            "Could not auto-sync Referral SQL. Copy the SQL below and run it in Supabase SQL Editor.",
        );
      }
      invalidateAllReferrals();
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const withdrawalMutation = useMutation({
    mutationFn: (vars: {
      withdrawalId: string;
      status: "approved" | "processing" | "paid" | "rejected";
      transactionReference?: string;
      adminNotes?: string;
    }) => updateWithdrawalFn({ data: vars }),
    onSuccess: () => {
      toast.success("Withdrawal status updated.");
      setActiveWithdrawal(null);
      setMomoReference("");
      setAdminNotes("");
      invalidateAllReferrals();
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const filteredTransactions = txQuery.data?.items ?? [];
  const filteredWithdrawals = wdQuery.data?.items ?? [];

  function toggleQualifyingPlan(planId: string) {
    setQualifyingPlans((prev) =>
      prev.includes(planId) ? prev.filter((id) => id !== planId) : [...prev, planId],
    );
  }

  function onSettingsSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    saveSettings.mutate();
  }

  if (query.isLoading) {
    return (
      <div className="py-20">
        <Spinner />
      </div>
    );
  }

  if (query.isError || !query.data) {
    return (
      <div className="rounded-2xl border border-destructive/40 bg-destructive/10 p-6">
        <p className="font-semibold text-destructive">Failed to load Referral Management data.</p>
        <Button className="mt-3" variant="secondary" onClick={() => query.refetch()}>
          Retry
        </Button>
      </div>
    );
  }

  const data = query.data;
  const a = data.analytics;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-3xl sm:text-4xl">Referral Management</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Manage UGX referral rewards, qualifying subscriptions, anti-fraud reviews, and Mobile Money payouts across Web &amp; Android.
          </p>
        </div>
        <Button variant="secondary" onClick={invalidateAllReferrals}>
          <RefreshCw className="size-4" /> Refresh
        </Button>
      </div>

      {!data.tablesReady && (
        <div className="space-y-4 rounded-2xl border border-warning/40 bg-warning/10 p-5">
          <div className="flex items-start gap-2.5 text-warning">
            <Database className="mt-0.5 size-5 shrink-0" />
            <div className="space-y-1.5">
              <p className="font-semibold">Referral database SQL sync required</p>
              <p className="text-sm text-muted-foreground">
                {data.missingTables.length > 0
                  ? `Missing Supabase tables: ${data.missingTables.join(", ")}.`
                  : "The referral tables are not yet available in Supabase."}{" "}
                Click <strong>Sync Referral SQL Now</strong> to run it via your server{" "}
                <code>DATABASE_URL</code>, or paste the SQL below into{" "}
                <strong>Supabase → SQL Editor</strong> and click <strong>Re-check Tables</strong>.
              </p>
              {data.syncError && (
                <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  Last sync error: {data.syncError}
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={syncSchemaMutation.isPending}
              onClick={() => syncSchemaMutation.mutate()}
            >
              <RefreshCw
                className={`size-4 ${syncSchemaMutation.isPending ? "animate-spin" : ""}`}
              />
              {syncSchemaMutation.isPending ? "Syncing Referral SQL…" : "Sync Referral SQL Now"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                if (navigator.clipboard?.writeText) {
                  navigator.clipboard
                    .writeText(data.setupSql)
                    .then(() => toast.success("Referral setup SQL copied!"))
                    .catch(() => toast.error("Copy blocked by browser — select the SQL box below."));
                } else {
                  toast.info("Select and copy the SQL from the box below.");
                }
              }}
            >
              <ClipboardCopy className="size-4" /> Copy Referral Setup SQL
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => query.refetch()}
            >
              Re-check Tables
            </Button>
          </div>

          <pre className="max-h-64 overflow-auto rounded-xl border border-border bg-background/90 p-3 font-mono text-xs leading-relaxed text-foreground">
            {data.setupSql}
          </pre>
        </div>
      )}

      {/* Top KPI Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        <KpiCard icon={Users} label="Registered Referrals" value={String(a.totalRegisteredReferrals)} />
        <KpiCard icon={CheckCircle2} label="Successful Referrals" value={String(a.totalSuccessfulReferrals)} accent="text-success" />
        <KpiCard icon={TrendingUp} label="Conversion Rate" value={`${a.conversionRatePercent}%`} accent="text-primary" />
        <KpiCard icon={Gift} label="Rewards Issued" value={formatUGX(a.totalRewardsIssuedUgx)} />
        <KpiCard icon={ShieldAlert} label="Pending Rewards" value={formatUGX(a.totalPendingRewardsUgx)} accent="text-warning" />
        <KpiCard icon={Wallet} label="Withdrawals Paid" value={formatUGX(a.totalWithdrawalsPaidUgx)} accent="text-success" />
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="mb-4 flex h-auto flex-wrap justify-start gap-1">
          <TabsTrigger value="analytics"><Award className="mr-1.5 size-4" />Analytics &amp; Top Referrers</TabsTrigger>
          <TabsTrigger value="settings"><Settings className="mr-1.5 size-4" />Referral Settings</TabsTrigger>
          <TabsTrigger value="transactions">
            <Gift className="mr-1.5 size-4" />Transactions
            {txQuery.data ? ` (${txQuery.data.total.toLocaleString()})` : ""}
          </TabsTrigger>
          <TabsTrigger value="withdrawals">
            <Wallet className="mr-1.5 size-4" />Withdrawals
            {wdQuery.data ? ` (${wdQuery.data.total.toLocaleString()})` : ""}
          </TabsTrigger>
          <TabsTrigger value="audit"><History className="mr-1.5 size-4" />Audit Log</TabsTrigger>
        </TabsList>

        {/* 1. ANALYTICS & TOP REFERRERS */}
        <TabsContent value="analytics" className="space-y-5">
          <div className="rounded-2xl border border-border bg-surface p-5">
            <h2 className="text-2xl font-display">Top Referring Users</h2>
            <p className="text-xs text-muted-foreground">Ranked by confirmed referral earnings in UGX.</p>
            {a.topReferrers.length === 0 ? (
              <p className="mt-5 rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
                No referral activity recorded yet.
              </p>
            ) : (
              <div className="mt-4 overflow-x-auto rounded-xl border border-border">
                <table className="w-full min-w-[600px] text-sm">
                  <thead className="bg-background/70 text-left text-xs uppercase text-muted-foreground">
                    <tr>
                      <th className="p-3">#</th>
                      <th className="p-3">User</th>
                      <th className="p-3">Referral Code</th>
                      <th className="p-3">Registered</th>
                      <th className="p-3">Subscribed</th>
                      <th className="p-3">Total Earned</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.topReferrers.map((u, idx) => (
                      <tr key={u.userId} className="border-t border-border">
                        <td className="p-3 font-mono text-xs text-muted-foreground">{idx + 1}</td>
                        <td className="p-3">
                          <p className="font-semibold">{u.name}</p>
                          <p className="text-xs text-muted-foreground">{u.email}</p>
                        </td>
                        <td className="p-3 font-mono text-xs font-bold">{u.referralCode || "—"}</td>
                        <td className="p-3">{u.totalReferrals}</td>
                        <td className="p-3 font-semibold text-success">{u.successfulReferrals}</td>
                        <td className="p-3 font-semibold text-primary">{formatUGX(u.totalEarnedUgx)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </TabsContent>

        {/* 2. REFERRAL SETTINGS */}
        <TabsContent value="settings">
          <form onSubmit={onSettingsSubmit} className="space-y-6 rounded-2xl border border-border bg-surface p-5 sm:p-6">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="flex items-center justify-between rounded-xl border border-border bg-background p-4">
                <div>
                  <p className="font-semibold">Enable Referral Program</p>
                  <p className="text-xs text-muted-foreground">Turn referrals on or off across Website &amp; Android.</p>
                </div>
                <Switch checked={isEnabled} onCheckedChange={setIsEnabled} />
              </div>

              <div className="flex items-center justify-between rounded-xl border border-border bg-background p-4">
                <div>
                  <p className="font-semibold">Enable Withdrawals</p>
                  <p className="text-xs text-muted-foreground">Allow users to submit MTN &amp; Airtel payout requests.</p>
                </div>
                <Switch checked={withdrawalsEnabled} onCheckedChange={setWithdrawalsEnabled} />
              </div>

              <div className="flex items-center justify-between rounded-xl border border-border bg-background p-4">
                <div>
                  <p className="font-semibold">First Subscription Only</p>
                  <p className="text-xs text-muted-foreground">Reward only the referred user&apos;s first qualifying subscription.</p>
                </div>
                <Switch checked={firstSubOnly} onCheckedChange={setFirstSubOnly} />
              </div>

              <div className="flex items-center justify-between rounded-xl border border-border bg-background p-4">
                <div>
                  <p className="font-semibold">Manual Reward Approval</p>
                  <p className="text-xs text-muted-foreground">Hold new rewards as Pending until an admin approves them.</p>
                </div>
                <Switch checked={manualReview} onCheckedChange={setManualReview} />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <Label htmlFor="adm-reward-ugx">Reward Per Referral (UGX)</Label>
                <Input
                  id="adm-reward-ugx"
                  type="number"
                  min={0}
                  step={50}
                  value={rewardAmount}
                  onChange={(e) => setRewardAmount(e.target.value)}
                  className="bg-background"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="adm-min-wd">Minimum Withdrawal (UGX)</Label>
                <Input
                  id="adm-min-wd"
                  type="number"
                  min={0}
                  step={100}
                  value={minimumWithdrawal}
                  onChange={(e) => setMinimumWithdrawal(e.target.value)}
                  className="bg-background"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="adm-camp-start">Campaign Start Date (optional)</Label>
                <Input
                  id="adm-camp-start"
                  type="date"
                  value={campaignStart}
                  onChange={(e) => setCampaignStart(e.target.value)}
                  className="bg-background"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="adm-camp-end">Campaign End Date (optional)</Label>
                <Input
                  id="adm-camp-end"
                  type="date"
                  value={campaignEnd}
                  onChange={(e) => setCampaignEnd(e.target.value)}
                  className="bg-background"
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label>Qualifying Subscriptions</Label>
              <p className="text-xs text-muted-foreground">
                Leave all unchecked to allow every paid subscription, or check specific subscriptions below.
              </p>
              <div className="grid gap-2.5 sm:grid-cols-3">
                {data.plans.map((p) => {
                  const checked = qualifyingPlans.includes(p.id) || qualifyingPlans.includes(p.code);
                  return (
                    <label
                      key={p.id}
                      className={`flex cursor-pointer items-center justify-between rounded-xl border p-3.5 text-sm ${
                        checked ? "border-primary bg-primary/10" : "border-border bg-background"
                      }`}
                    >
                      <div>
                        <p className="font-semibold">{p.name}</p>
                        <p className="text-xs text-muted-foreground">{formatUGX(p.price_ugx)}</p>
                      </div>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleQualifyingPlan(p.id)}
                        className="size-4 accent-primary"
                      />
                    </label>
                  );
                })}
              </div>
            </div>

            <Button type="submit" variant="hero" disabled={saveSettings.isPending}>
              {saveSettings.isPending ? "Saving settings…" : "Save Referral Settings"}
            </Button>
          </form>
        </TabsContent>

        {/* 3. REFERRAL TRANSACTIONS */}
        <TabsContent value="transactions" className="space-y-4">
          <div className="flex flex-wrap items-end gap-3 rounded-2xl border border-border bg-surface p-4">
            <div className="min-w-[220px] flex-1 space-y-1">
              <Label htmlFor="tx-search">Search user or code</Label>
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" />
                <Input
                  id="tx-search"
                  placeholder="Name, email, or referral code…"
                  value={txSearch}
                  onChange={(e) => {
                    setTxSearch(e.target.value);
                    setTxPage(1);
                  }}
                  className="bg-background pl-9"
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="tx-status">Status</Label>
              <select
                id="tx-status"
                value={txStatus}
                onChange={(e) => {
                  setTxStatus(
                    e.target.value as "all" | "pending" | "approved" | "rejected" | "reversed",
                  );
                  setTxPage(1);
                }}
                className="h-10 rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="all">All statuses</option>
                <option value="pending">Pending</option>
                <option value="approved">Approved</option>
                <option value="rejected">Rejected</option>
                <option value="reversed">Reversed</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="tx-date">From date</Label>
              <Input
                id="tx-date"
                type="date"
                value={txFromDate}
                onChange={(e) => {
                  setTxFromDate(e.target.value);
                  setTxPage(1);
                }}
                className="bg-background"
              />
            </div>
          </div>

          {reverseRewardId && (
            <div className="space-y-3 rounded-2xl border border-destructive/40 bg-destructive/10 p-4">
              <p className="font-semibold text-destructive">Reverse Referral Reward (Audit Record Required)</p>
              <Input
                placeholder="Reason for reversing this reward (e.g. duplicate account / chargeback)…"
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                className="bg-background"
              />
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={rewardMutation.isPending}
                  onClick={() =>
                    rewardMutation.mutate({
                      rewardId: reverseRewardId,
                      action: "reverse",
                      reason: reverseReason,
                    })
                  }
                >
                  Confirm Reversal
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setReverseRewardId(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}

          <div className="overflow-hidden rounded-2xl border border-border bg-surface">
            {txQuery.isLoading ? (
              <div className="py-12">
                <Spinner />
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[780px] text-sm">
                    <thead className="bg-background/70 text-left text-xs uppercase text-muted-foreground">
                      <tr>
                        <th className="p-3">Date</th>
                        <th className="p-3">Referrer</th>
                        <th className="p-3">Code</th>
                        <th className="p-3">Referred Subscriber</th>
                        <th className="p-3">Amount</th>
                        <th className="p-3">Status</th>
                        <th className="p-3 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredTransactions.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="p-8 text-center text-muted-foreground">
                            No matching referral reward transactions found.
                          </td>
                        </tr>
                      ) : (
                        filteredTransactions.map((tx) => (
                          <tr key={tx.id} className="border-t border-border">
                            <td className="whitespace-nowrap p-3 text-xs text-muted-foreground">{formatDateTime(tx.createdAt)}</td>
                            <td className="p-3">
                              <p className="font-semibold">{tx.referrerName}</p>
                              <p className="text-xs text-muted-foreground">{tx.referrerEmail}</p>
                            </td>
                            <td className="p-3 font-mono text-xs font-bold">{tx.referralCode || "—"}</td>
                            <td className="p-3">
                              <p className="font-medium">{tx.referredName}</p>
                              <p className="text-xs text-muted-foreground">{tx.referredEmail}</p>
                            </td>
                            <td className="whitespace-nowrap p-3 font-semibold">{formatUGX(tx.amount)}</td>
                            <td className="p-3">
                              <span className="rounded-full bg-background px-2.5 py-0.5 text-xs font-semibold capitalize">
                                {tx.status}
                              </span>
                              {tx.notes && <p className="mt-1 text-xs text-muted-foreground">{tx.notes}</p>}
                            </td>
                            <td className="whitespace-nowrap p-3 text-right">
                              <div className="flex justify-end gap-1.5">
                                {tx.status === "pending" && (
                                  <>
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      disabled={rewardMutation.isPending}
                                      onClick={() => rewardMutation.mutate({ rewardId: tx.id, action: "approve" })}
                                    >
                                      Approve
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="destructive"
                                      disabled={rewardMutation.isPending}
                                      onClick={() =>
                                        rewardMutation.mutate({
                                          rewardId: tx.id,
                                          action: "reject",
                                          reason: "Rejected during manual review",
                                        })
                                      }
                                    >
                                      Reject
                                    </Button>
                                  </>
                                )}
                                {(tx.status === "approved" || tx.status === "paid") && (
                                  <Button
                                    size="sm"
                                    variant="destructive"
                                    onClick={() => {
                                      setReverseRewardId(tx.id);
                                      setReverseReason("");
                                    }}
                                  >
                                    Reverse
                                  </Button>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <AdminPagination
                  page={txQuery.data?.page ?? txPage}
                  pageSize={txPageSize}
                  total={txQuery.data?.total ?? 0}
                  totalPages={txQuery.data?.totalPages ?? 1}
                  isFetching={txQuery.isFetching}
                  onPageChange={setTxPage}
                  onPageSizeChange={(n) => {
                    setTxPageSize(n);
                    setTxPage(1);
                  }}
                  itemLabel="transactions"
                />
              </>
            )}
          </div>
        </TabsContent>

        {/* 4. WITHDRAWAL MANAGEMENT */}
        <TabsContent value="withdrawals" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap gap-1.5">
                {(["all", "pending", "approved", "processing", "paid", "rejected"] as const).map((st) => (
                  <Button
                    key={st}
                    size="sm"
                    variant={withdrawalFilter === st ? "hero" : "secondary"}
                    className="capitalize"
                    onClick={() => {
                      setWithdrawalFilter(st);
                      setWdPage(1);
                    }}
                  >
                    {st}
                  </Button>
                ))}
              </div>
              <Input
                placeholder="Search user, phone or MoMo ref…"
                value={wdSearch}
                onChange={(e) => {
                  setWdSearch(e.target.value);
                  setWdPage(1);
                }}
                className="h-9 w-56 bg-surface"
              />
            </div>
            <p className="text-xs text-muted-foreground">
              Pending payouts total: <strong className="text-foreground">{formatUGX(a.totalWithdrawalsPendingUgx)}</strong>
            </p>
          </div>

          {activeWithdrawal && (
            <div className="space-y-4 rounded-2xl border border-primary/40 bg-surface p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xl font-display">
                    Process Withdrawal — {formatUGX(activeWithdrawal.amount)}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {activeWithdrawal.userName} ({activeWithdrawal.userEmail}) · {activeWithdrawal.payment_network}{" "}
                    {activeWithdrawal.phone_number}
                  </p>
                </div>
                <Button size="sm" variant="ghost" onClick={() => setActiveWithdrawal(null)}>
                  Close
                </Button>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="wd-ref">Mobile Money Transaction Reference (required for Paid)</Label>
                  <Input
                    id="wd-ref"
                    placeholder="e.g. MP261123.1450.A91823"
                    value={momoReference}
                    onChange={(e) => setMomoReference(e.target.value)}
                    className="bg-background font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="wd-notes">Admin Notes / Rejection Reason</Label>
                  <Input
                    id="wd-notes"
                    placeholder="Optional payout note or reason if rejecting…"
                    value={adminNotes}
                    onChange={(e) => setAdminNotes(e.target.value)}
                    className="bg-background"
                  />
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {activeWithdrawal.status === "pending" && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={withdrawalMutation.isPending}
                    onClick={() =>
                      withdrawalMutation.mutate({
                        withdrawalId: activeWithdrawal.id,
                        status: "approved",
                        adminNotes,
                      })
                    }
                  >
                    Approve Request
                  </Button>
                )}
                {(activeWithdrawal.status === "pending" || activeWithdrawal.status === "approved") && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={withdrawalMutation.isPending}
                    onClick={() =>
                      withdrawalMutation.mutate({
                        withdrawalId: activeWithdrawal.id,
                        status: "processing",
                        adminNotes,
                      })
                    }
                  >
                    Mark as Processing
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="hero"
                  disabled={withdrawalMutation.isPending}
                  onClick={() =>
                    withdrawalMutation.mutate({
                      withdrawalId: activeWithdrawal.id,
                      status: "paid",
                      transactionReference: momoReference,
                      adminNotes,
                    })
                  }
                >
                  Mark as Paid
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={withdrawalMutation.isPending}
                  onClick={() =>
                    withdrawalMutation.mutate({
                      withdrawalId: activeWithdrawal.id,
                      status: "rejected",
                      adminNotes,
                    })
                  }
                >
                  Reject &amp; Refund Balance
                </Button>
              </div>
            </div>
          )}

          <div className="overflow-hidden rounded-2xl border border-border bg-surface">
            {wdQuery.isLoading ? (
              <div className="py-12">
                <Spinner />
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[780px] text-sm">
                    <thead className="bg-background/70 text-left text-xs uppercase text-muted-foreground">
                      <tr>
                        <th className="p-3">Requested</th>
                        <th className="p-3">User</th>
                        <th className="p-3">Mobile Money</th>
                        <th className="p-3">Amount</th>
                        <th className="p-3">Status</th>
                        <th className="p-3">Reference / Notes</th>
                        <th className="p-3 text-right">Manage</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredWithdrawals.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="p-8 text-center text-muted-foreground">
                            No withdrawal requests in this status.
                          </td>
                        </tr>
                      ) : (
                        filteredWithdrawals.map((w) => (
                          <tr key={w.id} className="border-t border-border">
                            <td className="whitespace-nowrap p-3 text-xs text-muted-foreground">{formatDateTime(w.created_at)}</td>
                            <td className="p-3">
                              <p className="font-semibold">{w.userName}</p>
                              <p className="text-xs text-muted-foreground">{w.userEmail}</p>
                            </td>
                            <td className="whitespace-nowrap p-3">
                              <span className="font-semibold">{w.payment_network}</span>{" "}
                              <span className="text-muted-foreground">{w.phone_number}</span>
                            </td>
                            <td className="whitespace-nowrap p-3 font-semibold">{formatUGX(w.amount)}</td>
                            <td className="whitespace-nowrap p-3 capitalize">
                              <span className="rounded-full bg-background px-2.5 py-0.5 text-xs font-semibold">
                                {w.status}
                              </span>
                            </td>
                            <td className="p-3 text-xs">
                              {w.transaction_reference && (
                                <p className="font-mono text-foreground">{w.transaction_reference}</p>
                              )}
                              {w.admin_notes && <p className="text-muted-foreground">{w.admin_notes}</p>}
                              {!w.transaction_reference && !w.admin_notes && "—"}
                            </td>
                            <td className="whitespace-nowrap p-3 text-right">
                              {w.status !== "paid" && w.status !== "rejected" ? (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => {
                                    setActiveWithdrawal(w);
                                    setMomoReference(w.transaction_reference ?? "");
                                    setAdminNotes(w.admin_notes ?? "");
                                  }}
                                >
                                  Process
                                </Button>
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  {w.processed_at ? formatDate(w.processed_at) : "Finalized"}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <AdminPagination
                  page={wdQuery.data?.page ?? wdPage}
                  pageSize={wdPageSize}
                  total={wdQuery.data?.total ?? 0}
                  totalPages={wdQuery.data?.totalPages ?? 1}
                  isFetching={wdQuery.isFetching}
                  onPageChange={setWdPage}
                  onPageSizeChange={(n) => {
                    setWdPageSize(n);
                    setWdPage(1);
                  }}
                  itemLabel="withdrawals"
                />
              </>
            )}
          </div>
        </TabsContent>

        {/* 5. AUDIT LOG */}
        <TabsContent value="audit">
          <div className="overflow-x-auto rounded-2xl border border-border bg-surface">
            <table className="w-full min-w-[680px] text-sm">
              <thead className="bg-background/70 text-left text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="p-3">Time</th>
                  <th className="p-3">Admin</th>
                  <th className="p-3">Action</th>
                  <th className="p-3">Target</th>
                  <th className="p-3">Details</th>
                </tr>
              </thead>
              <tbody>
                {data.auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="p-8 text-center text-muted-foreground">
                      No admin audit records yet.
                    </td>
                  </tr>
                ) : (
                  data.auditLogs.map((log) => (
                    <tr key={log.id} className="border-t border-border">
                      <td className="whitespace-nowrap p-3 text-xs text-muted-foreground">{formatDateTime(log.created_at)}</td>
                      <td className="p-3 text-xs">{log.actorEmail}</td>
                      <td className="p-3 font-mono text-xs font-semibold">{log.action}</td>
                      <td className="p-3 font-mono text-xs text-muted-foreground">
                        {log.target_type}:{log.target_id.slice(0, 8)}
                      </td>
                      <td className="p-3 font-mono text-xs text-muted-foreground">
                        {JSON.stringify(log.details)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

const KpiCard = memo(function KpiCard({
  icon: Icon,
  label,
  value,
  accent = "text-foreground",
}: {
  icon: typeof Users;
  label: string;
  value: string;
  accent?: string;
}) {
  return (
    <div className="rounded-2xl border border-border bg-surface p-4">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5 text-primary" />
        <span className="truncate">{label}</span>
      </div>
      <p className={`mt-2 font-display text-2xl sm:text-3xl ${accent}`}>{value}</p>
    </div>
  );
});
