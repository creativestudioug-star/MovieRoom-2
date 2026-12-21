import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Clock,
  Globe,
  KeyRound,
  Lock,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Unlock,
} from "lucide-react";
import {
  getAdminSecurityEventsFn,
  unlockAdminAccountLockoutFn,
  verifyAdminSessionFn,
  type AdminSecurityEventItem,
} from "@/lib/admin.functions";
import { formatDateTime } from "@/lib/format";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { Spinner } from "@/components/ms/PageHeader";
import { AdminPagination } from "@/components/ms/admin/AdminPagination";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

const AdminAuthenticatorManager = lazy(() =>
  import("@/components/ms/admin/AdminAuthenticatorManager").then((m) => ({
    default: m.AdminAuthenticatorManager,
  })),
);

export const Route = createFileRoute("/_authenticated/admin/security")({
  component: AdminSecurityEventsPage,
});

type EventFilter = "all" | "failed_logins" | "lockouts" | "rate_limits" | "suspicious_ips" | "admin";

const EVENT_FILTERS: Array<{ id: EventFilter; label: string }> = [
  { id: "all", label: "All Events" },
  { id: "failed_logins", label: "Failed Logins" },
  { id: "lockouts", label: "Account Lockouts" },
  { id: "rate_limits", label: "Rate-Limit Violations" },
  { id: "suspicious_ips", label: "Suspicious IPs" },
  { id: "admin", label: "Admin Alerts" },
];

function formatDurationShort(seconds: number): string {
  if (seconds <= 0) return "Expired";
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

function tierDurationLabel(level: number): string {
  if (level >= 3) return "Tier 3 (1h)";
  if (level === 2) return "Tier 2 (30m)";
  if (level === 1) return "Tier 1 (15m)";
  return "No lockout";
}

function severityBadgeClass(severity: string): string {
  switch (severity) {
    case "critical":
      return "bg-destructive/20 text-destructive border border-destructive/40";
    case "high":
      return "bg-destructive/15 text-destructive";
    case "warn":
      return "bg-warning/15 text-warning";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function matchesFilter(ev: AdminSecurityEventItem, filter: EventFilter): boolean {
  if (filter === "all") return true;
  if (filter === "failed_logins") {
    return ev.eventType === "auth.login_failed" || ev.eventType === "auth.admin_login_failed";
  }
  if (filter === "lockouts") {
    return (
      ev.eventType === "auth.login_lockout" ||
      ev.eventType === "auth.admin_login_lockout" ||
      ev.eventType === "auth.account_unlocked"
    );
  }
  if (filter === "rate_limits") {
    return (
      ev.eventType === "api.rate_limited" ||
      ev.eventType.endsWith("_rate_limited") ||
      ev.statusCode === 429
    );
  }
  if (filter === "suspicious_ips") {
    return ev.eventType === "auth.suspicious_ip";
  }
  if (filter === "admin") {
    return (
      ev.eventType === "auth.admin_login_failed" ||
      ev.eventType === "auth.admin_login_lockout" ||
      ev.eventType === "admin.mfa_required" ||
      ev.eventType === "admin.role_changed"
    );
  }
  return true;
}

function AdminSecurityEventsPage() {
  const router = useRouter();
  const { adminSession } = Route.useRouteContext();
  const qc = useQueryClient();
  const fetchSecurity = useServerFn(getAdminSecurityEventsFn);
  const unlockAccountFn = useServerFn(unlockAdminAccountLockoutFn);
  const [filter, setFilter] = useState<EventFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const debouncedSearch = useDebouncedValue(searchQuery, 200);
  const [eventsPage, setEventsPage] = useState(1);
  const [eventsPageSize, setEventsPageSize] = useState(25);
  const [unlockingEmail, setUnlockingEmail] = useState<string | null>(null);
  const [authAppsOpen, setAuthAppsOpen] = useState(false);

  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: ["admin-security-events"],
    queryFn: () => fetchSecurity(),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });

  const unlockMutation = useMutation({
    mutationFn: async (email: string) => {
      setUnlockingEmail(email);
      return unlockAccountFn({ data: { email } });
    },
    onSuccess: () => {
      toast.success("Account lockout cleared.");
      void qc.invalidateQueries({ queryKey: ["admin-security-events"] });
    },
    onError: (err: Error) => {
      toast.error(err.message || "Could not unlock account.");
    },
    onSettled: () => {
      setUnlockingEmail(null);
    },
  });

  useEffect(() => {
    setEventsPage(1);
  }, [filter, debouncedSearch, eventsPageSize]);

  const filteredEvents = useMemo(() => {
    const list = data?.events ?? [];
    const q = debouncedSearch.trim().toLowerCase();
    return list.filter((ev) => {
      if (!matchesFilter(ev, filter)) return false;
      if (!q) return true;
      return (
        ev.eventType.toLowerCase().includes(q) ||
        ev.identifierHint.toLowerCase().includes(q) ||
        ev.ipHint.toLowerCase().includes(q) ||
        ev.requestPath.toLowerCase().includes(q) ||
        ev.reason.toLowerCase().includes(q)
      );
    });
  }, [data?.events, filter, debouncedSearch]);

  const eventsTotalPages = Math.max(1, Math.ceil(filteredEvents.length / eventsPageSize));
  const pagedEvents = useMemo(() => {
    const start = (eventsPage - 1) * eventsPageSize;
    return filteredEvents.slice(start, start + eventsPageSize);
  }, [filteredEvents, eventsPage, eventsPageSize]);

  if (isLoading || !data) return <Spinner />;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2.5 text-3xl sm:text-5xl">
            <ShieldAlert className="size-7 text-primary sm:size-9" />
            Security Events
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Real-time authentication lockouts, IP rate-limit enforcement, and suspicious activity.
            Passwords, tokens, and session secrets are automatically redacted.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {adminSession.mfaSupported && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAuthAppsOpen(true)}
            >
              <KeyRound className="size-4" />
              Authenticator Apps
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            <RefreshCw className={`size-4 ${isFetching ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-2xl border border-border bg-surface p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Temporarily Locked</span>
            <Lock className="size-4 text-destructive" />
          </div>
          <p className="mt-2 font-display text-3xl">{data.summary.activeLockoutsCount}</p>
        </div>
        <div className="rounded-2xl border border-border bg-surface p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Failed Logins (24h)</span>
            <AlertTriangle className="size-4 text-warning" />
          </div>
          <p className="mt-2 font-display text-3xl">{data.summary.failedLogins24h}</p>
        </div>
        <div className="rounded-2xl border border-border bg-surface p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Rate-Limit Violations (24h)</span>
            <Clock className="size-4 text-primary" />
          </div>
          <p className="mt-2 font-display text-3xl">{data.summary.rateLimitViolations24h}</p>
        </div>
        <div className="rounded-2xl border border-border bg-surface p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Suspicious IPs</span>
            <Globe className="size-4 text-destructive" />
          </div>
          <p className="mt-2 font-display text-3xl">{data.summary.suspiciousIpsCount}</p>
        </div>
        <div className="rounded-2xl border border-border bg-surface p-4">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Admin Alerts (24h)</span>
            <ShieldCheck className="size-4 text-warning" />
          </div>
          <p className="mt-2 font-display text-3xl">{data.summary.adminTargeted24h}</p>
        </div>
      </div>

      {/* Temporarily Locked Accounts & Repeated Login Attempts */}
      <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-xl sm:text-2xl">
              <Lock className="size-5 text-destructive" />
              Temporarily Locked Accounts &amp; Repeated Attempts
            </h2>
            <p className="text-xs text-muted-foreground">
              Progressive lockouts automatically expire (15m &rarr; 30m &rarr; 1h) and reset on
              successful login.
            </p>
          </div>
        </div>

        {data.lockouts.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No locked accounts or repeated failed login attempts currently recorded.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[740px] text-xs sm:text-sm">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3">Account</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Failed Attempts</th>
                  <th className="py-2 pr-3">Lockout Tier</th>
                  <th className="py-2 pr-3">Locked At</th>
                  <th className="py-2 pr-3">Expires / Remaining</th>
                  <th className="py-2 pr-3">Last IP Subnet</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {data.lockouts.map((row) => (
                  <tr key={row.emailNormalized} className="border-t border-border">
                    <td className="py-2.5 pr-3 font-mono text-xs">{row.identifierHint}</td>
                    <td className="py-2.5 pr-3">
                      {row.isCurrentlyLocked ? (
                        <Badge className="bg-destructive/15 text-destructive">Locked</Badge>
                      ) : (
                        <Badge className="bg-warning/15 text-warning">Monitoring</Badge>
                      )}
                    </td>
                    <td className="py-2.5 pr-3 font-semibold">{row.failedAttempts}</td>
                    <td className="py-2.5 pr-3 text-muted-foreground">
                      {tierDurationLabel(row.lockoutLevel)}
                    </td>
                    <td className="py-2.5 pr-3 whitespace-nowrap text-muted-foreground">
                      {row.lastLockedAt ? formatDateTime(row.lastLockedAt) : "—"}
                    </td>
                    <td className="py-2.5 pr-3 whitespace-nowrap">
                      {row.isCurrentlyLocked && row.lockedUntil ? (
                        <span className="font-medium text-destructive">
                          {formatDurationShort(row.remainingSeconds)} left
                        </span>
                      ) : row.lockedUntil ? (
                        <span className="text-muted-foreground">
                          Expired {formatDateTime(row.lockedUntil)}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs text-muted-foreground">
                      {row.lastIpHint}
                    </td>
                    <td className="py-2.5 text-right">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={unlockMutation.isPending && unlockingEmail === row.emailNormalized}
                        onClick={() => unlockMutation.mutate(row.emailNormalized)}
                      >
                        <Unlock className="size-3.5" />
                        {row.isCurrentlyLocked ? "Unlock" : "Reset"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Suspicious IP Addresses */}
      <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
        <div className="mb-4">
          <h2 className="flex items-center gap-2 text-xl sm:text-2xl">
            <Globe className="size-5 text-warning" />
            Suspicious IP Subnets
          </h2>
          <p className="text-xs text-muted-foreground">
            IP networks exhibiting repeated login failures, credential spraying across multiple
            accounts, or rate-limit violations receive stricter adaptive limits.
          </p>
        </div>

        {data.suspiciousIps.length === 0 ? (
          <p className="text-sm text-muted-foreground">No suspicious IP activity detected.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-xs sm:text-sm">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3">IP Subnet</th>
                  <th className="py-2 pr-3">Failed Logins</th>
                  <th className="py-2 pr-3">Rate-Limit Hits</th>
                  <th className="py-2 pr-3">Lockouts Triggered</th>
                  <th className="py-2 pr-3">Distinct Accounts</th>
                  <th className="py-2 pr-3">Suspicious Alerts</th>
                  <th className="py-2">Last Seen</th>
                </tr>
              </thead>
              <tbody>
                {data.suspiciousIps.map((ip) => (
                  <tr key={ip.ipHint} className="border-t border-border">
                    <td className="py-2.5 pr-3 font-mono text-xs font-medium">{ip.ipHint}</td>
                    <td className="py-2.5 pr-3">{ip.failedLogins}</td>
                    <td className="py-2.5 pr-3">{ip.rateLimitViolations}</td>
                    <td className="py-2.5 pr-3">{ip.lockouts}</td>
                    <td className="py-2.5 pr-3">{ip.distinctAccounts}</td>
                    <td className="py-2.5 pr-3">
                      {ip.suspiciousAlerts > 0 ? (
                        <Badge className="bg-destructive/15 text-destructive">
                          {ip.suspiciousAlerts} escalated
                        </Badge>
                      ) : (
                        <span className="text-muted-foreground">0</span>
                      )}
                    </td>
                    <td className="py-2.5 whitespace-nowrap text-muted-foreground">
                      {formatDateTime(ip.lastSeenAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Security Events Audit Stream */}
      <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-xl sm:text-2xl">Security Events Log</h2>
          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter by event, IP, account, reason…"
              className="h-9 bg-background pl-9 text-sm"
            />
          </div>
        </div>

        <div className="mb-4 flex flex-wrap gap-2">
          {EVENT_FILTERS.map((f) => (
            <Button
              key={f.id}
              type="button"
              size="sm"
              variant={filter === f.id ? "default" : "secondary"}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
            </Button>
          ))}
        </div>

        {filteredEvents.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No security events match the current filter.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-xs sm:text-sm">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3">Timestamp</th>
                  <th className="py-2 pr-3">Severity</th>
                  <th className="py-2 pr-3">Event</th>
                  <th className="py-2 pr-3">Account</th>
                  <th className="py-2 pr-3">IP Subnet</th>
                  <th className="py-2 pr-3">Endpoint</th>
                  <th className="py-2">Reason / Details</th>
                </tr>
              </thead>
              <tbody>
                {pagedEvents.map((ev) => (
                  <tr key={ev.id} className="border-t border-border align-top">
                    <td className="py-2.5 pr-3 whitespace-nowrap text-muted-foreground">
                      {formatDateTime(ev.createdAt)}
                    </td>
                    <td className="py-2.5 pr-3">
                      <Badge className={`uppercase text-[10px] ${severityBadgeClass(ev.severity)}`}>
                        {ev.severity}
                      </Badge>
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs">{ev.eventType}</td>
                    <td className="py-2.5 pr-3 font-mono text-xs text-muted-foreground">
                      {ev.identifierHint || "—"}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs text-muted-foreground">
                      {ev.ipHint}
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs text-muted-foreground">
                      {ev.requestPath || "—"}
                      {ev.statusCode ? ` (${ev.statusCode})` : ""}
                    </td>
                    <td className="py-2.5 text-xs text-muted-foreground">
                      <div className="font-medium text-foreground/90">{ev.reason || "—"}</div>
                      {ev.detailsJson && ev.detailsJson !== "{}" && (
                        <div className="mt-0.5 max-w-xs truncate font-mono text-[11px] text-muted-foreground">
                          {ev.detailsJson}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="mt-4">
          <AdminPagination
            page={eventsPage}
            pageSize={eventsPageSize}
            total={filteredEvents.length}
            totalPages={eventsTotalPages}
            onPageChange={setEventsPage}
            onPageSizeChange={(size) => {
              setEventsPageSize(size);
              setEventsPage(1);
            }}
            itemLabel="events"
          />
        </div>
      </div>

      {authAppsOpen && (
        <Dialog open={authAppsOpen} onOpenChange={setAuthAppsOpen}>
          <DialogContent className="max-h-[90dvh] max-w-md overflow-y-auto border-border bg-background p-0">
            <DialogHeader className="sr-only">
              <DialogTitle>Admin Authenticator Apps</DialogTitle>
            </DialogHeader>
            <Suspense fallback={<Spinner />}>
              <AdminAuthenticatorManager
                mfaPolicyEnforced={adminSession.mfaPolicyEnforced}
                onChanged={async () => {
                  await verifyAdminSessionFn({ data: { fresh: true } }).catch(() => null);
                  await router.invalidate();
                  void qc.invalidateQueries({ queryKey: ["admin-security-events"] });
                }}
              />
            </Suspense>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
