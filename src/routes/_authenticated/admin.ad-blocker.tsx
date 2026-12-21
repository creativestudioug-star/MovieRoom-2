import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import {
  Ban,
  Check,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  getAdminAdBlockerConfigFn,
  updateAdminAdBlockerConfigFn,
} from "@/lib/ad-blocker.functions";
import {
  applyAdminAdShieldConfig,
  normalizeDomainRule,
  type AdBlockCategory,
  type AdBlockCategoryConfig,
  type AdBlockProtectionLevel,
} from "@/lib/ad-shield-store";
import { formatDateTime } from "@/lib/format";
import { AD_BLOCKER_FILTER_STATS } from "@/lib/site-ad-blocker";
import { Spinner } from "@/components/ms/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/admin/ad-blocker")({
  head: () => ({
    meta: [
      { title: "Ad Blocker Settings — MovieStream Admin" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: AdminAdBlockerPage,
});

const DEFAULT_CATEGORIES: AdBlockCategoryConfig = {
  ads: true,
  popups: true,
  trackers: true,
  clickShield: true,
  cosmetic: true,
};

const CATEGORY_META: Array<{
  key: AdBlockCategory;
  title: string;
  description: string;
  ruleSummary: string;
}> = [
  {
    key: "clickShield",
    title: "Player Click-Shield (Block New-Tab Clicks)",
    description:
      "Absorbs clicks over embedded players and routes playback through safe host controls so clicks never spawn popunder ad tabs.",
    ruleSummary: "Active player guard",
  },
  {
    key: "popups",
    title: "Popups, Popunders & Redirects",
    description:
      "Blocks window.open, detached synthetic links, middle-click hijackers, external _blank redirects, and popunder networks.",
    ruleSummary: `${AD_BLOCKER_FILTER_STATS.popupsRules} rules`,
  },
  {
    key: "ads",
    title: "Ads & Banners (EasyList Core)",
    description:
      "Blocks ad networks, prebid scripts, VAST/VPAID ad tags, and banner slots on fetch, XHR, WebSocket, and DOM injections.",
    ruleSummary: `${AD_BLOCKER_FILTER_STATS.adsRules} rules`,
  },
  {
    key: "trackers",
    title: "Trackers & Analytics (EasyPrivacy)",
    description:
      "Blocks third-party tracking beacons, sendBeacon telemetry, and cross-site fingerprinting scripts.",
    ruleSummary: `${AD_BLOCKER_FILTER_STATS.trackersRules} rules`,
  },
  {
    key: "cosmetic",
    title: "Cosmetic & Overlay Cleaner",
    description:
      "Prunes injected ad containers, meta-refresh redirects, and invisible full-screen click-trap layers.",
    ruleSummary: "DOM mutation guard",
  },
];

function AdminAdBlockerPage() {
  const qc = useQueryClient();
  const fetchConfig = useServerFn(getAdminAdBlockerConfigFn);
  const saveConfig = useServerFn(updateAdminAdBlockerConfigFn);

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["admin-ad-blocker-config"],
    queryFn: () => fetchConfig(),
    staleTime: 10_000,
  });

  const [enabled, setEnabled] = useState(true);
  const [protectionLevel, setProtectionLevel] = useState<AdBlockProtectionLevel>("strict");
  const [categories, setCategories] = useState<AdBlockCategoryConfig>({ ...DEFAULT_CATEGORIES });
  const [customBlockedDomains, setCustomBlockedDomains] = useState<string[]>([]);
  const [customAllowedDomains, setCustomAllowedDomains] = useState<string[]>([]);
  const [ruleInput, setRuleInput] = useState("");
  const [ruleType, setRuleType] = useState<"block" | "allow">("block");
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (!data || dirty) return;
    setEnabled(data.enabled);
    setProtectionLevel(data.protectionLevel);
    setCategories({ ...data.categories });
    setCustomBlockedDomains([...data.customBlockedDomains]);
    setCustomAllowedDomains([...data.customAllowedDomains]);
  }, [data, dirty]);

  const saveMut = useMutation({
    mutationFn: () =>
      saveConfig({
        data: {
          enabled,
          protectionLevel,
          categories,
          customBlockedDomains,
          customAllowedDomains,
        },
      }),
    onSuccess: (updated) => {
      setDirty(false);
      setEnabled(updated.enabled);
      setProtectionLevel(updated.protectionLevel);
      setCategories({ ...updated.categories });
      setCustomBlockedDomains([...updated.customBlockedDomains]);
      setCustomAllowedDomains([...updated.customAllowedDomains]);
      qc.setQueryData(["admin-ad-blocker-config"], updated);
      applyAdminAdShieldConfig({
        enabled: updated.enabled,
        protectionLevel: updated.protectionLevel,
        categories: updated.categories,
        customBlockedDomains: updated.customBlockedDomains,
        customAllowedDomains: updated.customAllowedDomains,
      });
      toast.success(
        updated.enabled
          ? `Global Ad Blocker saved (${updated.protectionLevel === "strict" ? "Strict" : "Standard"}) for all users.`
          : "Global Ad Blocker paused for all users.",
      );
    },
    onError: (e: Error) => {
      toast.error(e.message || "Failed to save global ad-blocker settings.");
    },
  });

  function handleAddDomainRule(e: FormEvent) {
    e.preventDefault();
    const normalized = normalizeDomainRule(ruleInput);
    if (!normalized) {
      setRuleError("Enter a valid domain such as ads.example.com");
      return;
    }
    setRuleError(null);
    if (ruleType === "block") {
      setCustomBlockedDomains((prev) =>
        prev.includes(normalized) ? prev : [normalized, ...prev].slice(0, 100),
      );
      setCustomAllowedDomains((prev) => prev.filter((d) => d !== normalized));
    } else {
      setCustomAllowedDomains((prev) =>
        prev.includes(normalized) ? prev : [normalized, ...prev].slice(0, 100),
      );
      setCustomBlockedDomains((prev) => prev.filter((d) => d !== normalized));
    }
    setRuleInput("");
    setDirty(true);
  }

  function handleResetDefaults() {
    setEnabled(true);
    setProtectionLevel("strict");
    setCategories({ ...DEFAULT_CATEGORIES });
    setCustomBlockedDomains([]);
    setCustomAllowedDomains([]);
    setDirty(true);
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    saveMut.mutate();
  }

  if (isLoading && !data) return <Spinner />;

  if (isError) {
    return (
      <div className="space-y-4">
        <h1 className="text-3xl sm:text-5xl">Global Ad Blocker</h1>
        <div className="rounded-2xl border border-destructive/40 bg-destructive/10 p-5 text-sm">
          <p className="font-semibold text-foreground">Could not load ad-blocker settings</p>
          <p className="mt-1 text-muted-foreground">
            {error instanceof Error ? error.message : "Please try again."}
          </p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => void refetch()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  const liveEnabled = data?.enabled ?? true;
  const totalRules = AD_BLOCKER_FILTER_STATS.totalBuiltInRules + customBlockedDomains.length;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-3xl sm:text-5xl">Global Ad Blocker</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Centrally manage AdBlock Shield protection for all users. Ad-blocker controls are hidden
            from regular users and enforced silently from these admin settings.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          <RefreshCw className={`size-4 ${isFetching ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {/* Live Status Banner */}
      <div
        className={`flex flex-wrap items-center justify-between gap-4 rounded-2xl border p-5 transition-colors ${
          liveEnabled
            ? "border-emerald-500/35 bg-emerald-500/10"
            : "border-amber-500/40 bg-amber-500/10"
        }`}
      >
        <div className="flex items-start gap-3">
          {liveEnabled ? (
            <ShieldCheck className="mt-0.5 size-6 shrink-0 text-emerald-500" />
          ) : (
            <ShieldAlert className="mt-0.5 size-6 shrink-0 text-amber-500" />
          )}
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-semibold text-foreground">
                {liveEnabled
                  ? "Global Ad Blocker is ACTIVE for All Users"
                  : "Global Ad Blocker is Currently Paused"}
              </p>
              <Badge
                className={
                  liveEnabled
                    ? "bg-emerald-500/20 text-emerald-400"
                    : "bg-amber-500/20 text-amber-400"
                }
              >
                {liveEnabled
                  ? `${data?.protectionLevel === "standard" ? "STANDARD" : "STRICT"} · ${totalRules} RULES`
                  : "PAUSED"}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {liveEnabled
                ? "All visitors and subscribers automatically receive popup, ad-network, tracker, and Click-Shield protection with zero user-facing settings."
                : "Ad blocking is paused globally until you re-enable it here."}
            </p>
            {data?.updatedAt && (
              <p className="text-[11px] text-muted-foreground/80">
                Last saved {formatDateTime(data.updatedAt)}
                {data.updatedByEmail ? ` by ${data.updatedByEmail}` : ""}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Main Global Policy Form */}
      <form onSubmit={handleSubmit} className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-5 rounded-2xl border border-border bg-surface p-5 sm:p-6 lg:col-span-2">
          {/* Master Toggle & Protection Level */}
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-background p-4">
            <div className="space-y-1">
              <Label
                htmlFor="global-adblock-enabled"
                className="flex items-center gap-2 text-base font-semibold text-foreground"
              >
                <ShieldCheck className="size-4 text-primary" />
                Enable Ad Blocker for All Users
              </Label>
              <p className="text-xs text-muted-foreground">
                Applies site-wide across all browsers, embedded players, and video players.
              </p>
            </div>
            <div className="flex items-center gap-3">
              <span
                className={`text-xs font-bold tracking-wider uppercase ${
                  enabled ? "text-emerald-400" : "text-muted-foreground"
                }`}
              >
                {enabled ? "ON" : "OFF"}
              </span>
              <Switch
                id="global-adblock-enabled"
                checked={enabled}
                onCheckedChange={(checked) => {
                  setEnabled(checked);
                  setDirty(true);
                }}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-background p-4">
            <div className="space-y-0.5">
              <p className="text-sm font-semibold text-foreground">Protection Level</p>
              <p className="text-xs text-muted-foreground">
                Strict enables every filter layer by default; Standard lets you customize individual
                layers below.
              </p>
            </div>
            <div
              role="group"
              aria-label="Global ad blocker protection level"
              className="inline-flex items-center rounded-lg border border-border bg-muted/40 p-0.5"
            >
              <button
                type="button"
                onClick={() => {
                  setProtectionLevel("strict");
                  setCategories({ ...DEFAULT_CATEGORIES });
                  setDirty(true);
                }}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-semibold transition-colors",
                  protectionLevel === "strict"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Strict
              </button>
              <button
                type="button"
                onClick={() => {
                  setProtectionLevel("standard");
                  setDirty(true);
                }}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-semibold transition-colors",
                  protectionLevel === "standard"
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Standard
              </button>
            </div>
          </div>

          {/* Filter Categories */}
          <div className="space-y-2">
            <h2 className="text-sm font-semibold text-foreground">Filter Lists &amp; Guards</h2>
            <div className="divide-y divide-border rounded-xl border border-border bg-background px-4">
              {CATEGORY_META.map((item) => {
                const isChecked = categories[item.key];
                return (
                  <div key={item.key} className="flex items-start justify-between gap-4 py-3.5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">{item.title}</span>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {item.ruleSummary}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                        {item.description}
                      </p>
                    </div>
                    <Switch
                      checked={enabled && isChecked}
                      disabled={!enabled}
                      onCheckedChange={(checked) => {
                        setCategories((prev) => ({ ...prev, [item.key]: checked }));
                        if (!checked && protectionLevel === "strict") {
                          setProtectionLevel("standard");
                        }
                        setDirty(true);
                      }}
                      aria-label={`Toggle ${item.title}`}
                      className="mt-0.5 shrink-0"
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {/* Custom Global Domain Rules */}
          <div className="space-y-3 rounded-xl border border-border bg-background p-4">
            <div>
              <h2 className="text-sm font-semibold text-foreground">Global Custom Domain Rules</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Add extra ad domains to block or trusted domains to allow for all users.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Rule action"
                value={ruleType}
                onChange={(e) => setRuleType(e.target.value === "allow" ? "allow" : "block")}
                className="h-9 rounded-md border border-border bg-surface px-2.5 text-xs text-foreground outline-none focus:ring-1 focus:ring-primary"
              >
                <option value="block">Block domain</option>
                <option value="allow">Allow domain</option>
              </select>
              <Input
                value={ruleInput}
                onChange={(e) => {
                  setRuleInput(e.target.value);
                  if (ruleError) setRuleError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddDomainRule(e);
                  }
                }}
                placeholder="e.g. popads.example.com"
                aria-label="Custom domain rule"
                className="h-9 min-w-[200px] flex-1 bg-surface text-xs"
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-9"
                onClick={(e) => handleAddDomainRule(e)}
              >
                <Plus className="size-3.5" />
                Add Rule
              </Button>
            </div>

            {ruleError && <p className="text-xs text-destructive">{ruleError}</p>}

            <div className="grid gap-4 pt-2 sm:grid-cols-2">
              <div>
                <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Ban className="size-3.5 text-primary" />
                  Custom Blocked ({customBlockedDomains.length})
                </p>
                {customBlockedDomains.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No custom blocked domains.</p>
                ) : (
                  <ul className="divide-y divide-border border-t border-border">
                    {customBlockedDomains.map((dom) => (
                      <li
                        key={dom}
                        className="flex items-center justify-between gap-2 py-1.5 font-mono text-xs"
                      >
                        <span className="truncate">{dom}</span>
                        <button
                          type="button"
                          onClick={() => {
                            setCustomBlockedDomains((prev) => prev.filter((d) => d !== dom));
                            setDirty(true);
                          }}
                          aria-label={`Remove blocked domain ${dom}`}
                          className="text-muted-foreground hover:text-destructive"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Check className="size-3.5 text-emerald-500" />
                  Custom Allowed ({customAllowedDomains.length})
                </p>
                {customAllowedDomains.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No custom allowed domains.</p>
                ) : (
                  <ul className="divide-y divide-border border-t border-border">
                    {customAllowedDomains.map((dom) => (
                      <li
                        key={dom}
                        className="flex items-center justify-between gap-2 py-1.5 font-mono text-xs"
                      >
                        <span className="truncate">{dom}</span>
                        <button
                          type="button"
                          onClick={() => {
                            setCustomAllowedDomains((prev) => prev.filter((d) => d !== dom));
                            setDirty(true);
                          }}
                          aria-label={`Remove allowed domain ${dom}`}
                          className="text-muted-foreground hover:text-destructive"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>

          {/* Save Actions */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saveMut.isPending}
              onClick={handleResetDefaults}
            >
              <RotateCcw className="size-4" />
              Reset to Strict Defaults
            </Button>
            <Button type="submit" variant="hero" disabled={saveMut.isPending}>
              <Save className="size-4" />
              {saveMut.isPending ? "Saving…" : "Save Global Settings"}
            </Button>
          </div>
        </div>

        {/* Side Enforcement Summary */}
        <aside className="space-y-4">
          <div className="rounded-2xl border border-border bg-surface p-5">
            <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold">
              <ShieldCheck className="size-5 text-primary" /> Admin-Only Policy
            </h2>
            <ul className="space-y-2.5 text-xs leading-relaxed text-muted-foreground">
              <li className="rounded-lg border border-border bg-background p-3">
                <strong className="block text-foreground">Hidden From Regular Users</strong>
                All AdBlock Shield buttons, filter panels, and Click-Shield toggles are hidden from
                end users across the catalog and video players.
              </li>
              <li className="rounded-lg border border-border bg-background p-3">
                <strong className="block text-foreground">Enforced Site-Wide</strong>
                Every visitor automatically fetches your saved policy from{" "}
                <code className="text-foreground">/api/public/ad-blocker-config</code> and applies
                it immediately.
              </li>
              <li className="rounded-lg border border-border bg-background p-3">
                <strong className="block text-foreground">Audited Admin Changes</strong>
                Only authenticated administrators can modify these settings; every update is
                validated server-side and recorded in admin audit logs.
              </li>
            </ul>
          </div>
        </aside>
      </form>
    </div>
  );
}
