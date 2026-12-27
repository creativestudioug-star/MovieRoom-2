import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { lazy, memo, Suspense } from "react";
import {
  CheckCircle2,
  Code2,
  DollarSign,
  Globe,
  Globe2,
  Languages,
  Radio,
  RefreshCw,
  Shield,
  ShieldAlert,
  UserCheck,
  UserX,
  Users,
} from "lucide-react";
import { getAdminOverviewFn } from "@/lib/admin.functions";
import { AXIS_NON_TRANSLATED_ENABLED, HIDE_YOCINEMA_CATALOG } from "@/lib/catalog";
import { getMunowatchAdminDashboard } from "@/lib/munowatch.functions";
import { getYocinemaDashboard } from "@/lib/yocinema.functions";
import { getAxisAdminDashboardFn } from "@/lib/yocinema-axis.functions";
import { formatDateTime, formatUGX } from "@/lib/format";
import { Spinner } from "@/components/ms/PageHeader";
import { Button } from "@/components/ui/button";

const AdminOverviewCharts = lazy(() => import("@/components/ms/admin/AdminOverviewCharts"));

export const Route = createFileRoute("/_authenticated/admin/")({ component: Overview });

const Stat = memo(function Stat({
  label,
  value,
  icon: Icon,
}: {
  label: string;
  value: string | number;
  icon: typeof Users;
}) {
  return (
    <div className="min-w-0 rounded-2xl border border-border bg-surface p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
        <span className="truncate">{label}</span>
        <Icon className="size-4 shrink-0 text-primary" />
      </div>
      <p className="mt-2 truncate font-display text-3xl sm:text-4xl">{value}</p>
    </div>
  );
});

function ChartsSkeleton() {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="h-[316px] animate-pulse rounded-2xl border border-border bg-surface" />
        <div className="h-[316px] animate-pulse rounded-2xl border border-border bg-surface" />
      </div>
      <div className="h-[336px] animate-pulse rounded-2xl border border-border bg-surface" />
    </div>
  );
}

function Overview() {
  const fetchOverview = useServerFn(getAdminOverviewFn);
  const fetchYo = useServerFn(getYocinemaDashboard);
  const fetchAxis = useServerFn(getAxisAdminDashboardFn);
  const fetchMuno = useServerFn(getMunowatchAdminDashboard);

  // Skip querying disconnected YoCinema/Axis APIs on Overview to avoid 11+ redundant DB/probe calls
  const yo = useQuery({
    queryKey: ["admin-yocinema"],
    queryFn: () => fetchYo(),
    enabled: !HIDE_YOCINEMA_CATALOG,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const axis = useQuery({
    queryKey: ["admin-non-translated"],
    queryFn: () => fetchAxis(),
    enabled: AXIS_NON_TRANSLATED_ENABLED,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const muno = useQuery({
    queryKey: ["admin-munowatch-overview"],
    queryFn: () => fetchMuno({ data: { includeDiagnostics: false } }),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const { data, isLoading } = useQuery({
    queryKey: ["admin-stats"],
    queryFn: () => fetchOverview(),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  if (isLoading || !data) return <Spinner />;

  const lastLog = yo.data?.logs?.[0] as
    | { finished_at?: string | null; status?: string }
    | undefined;
  const munoAnalytics = muno.data?.analytics;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-4">
        <h1 className="text-3xl leading-tight sm:text-5xl">Overview</h1>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:gap-2.5">
          <Button asChild size="sm" variant="secondary" className="min-w-0 flex-1 shrink-0 sm:flex-none">
            <Link to="/admin/api">
              <Code2 className="size-3.5 shrink-0 text-primary" /> Developer API
            </Link>
          </Button>
          <Button asChild size="sm" variant="secondary" className="min-w-0 flex-1 shrink-0 sm:flex-none">
            <Link to="/admin/security">
              <ShieldAlert className="size-3.5 shrink-0 text-primary" /> Security Events
            </Link>
          </Button>
          {munoAnalytics && (
            <div className="flex w-full flex-wrap items-center gap-2.5 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-xs sm:w-auto sm:gap-3 sm:px-4 sm:text-sm">
              <span
                className={`size-2.5 shrink-0 rounded-full ${munoAnalytics.scheduler?.enabled ? "bg-success" : "bg-warning"}`}
              />
              <span className="min-w-0 flex-1 break-words">
                Munowatch: {munoAnalytics.totals.munowatchMovies}m,{" "}
                {munoAnalytics.totals.munowatchSeries}s · {munoAnalytics.today.totalAddedToday}{" "}
                today
              </span>
              <Button asChild size="sm" variant="secondary" className="shrink-0">
                <Link to="/admin/munowatch">
                  <Radio className="size-3.5" /> Auto-Sync
                </Link>
              </Button>
            </div>
          )}
          {yo.data?.connection && yo.data?.counts && (
            <div className="flex w-full flex-wrap items-center gap-2.5 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-xs sm:w-auto sm:gap-3 sm:px-4 sm:text-sm">
              <span
                className={`size-2.5 shrink-0 rounded-full ${yo.data.connection.authenticated ? "bg-success" : "bg-warning"}`}
              />
              <span className="min-w-0 flex-1 break-words">
                Translated API: {yo.data.connection.authenticated ? "Connected" : "Key needed"} ·{" "}
                {yo.data.counts.importedMovies} movies, {yo.data.counts.importedSeries} series
                {lastLog?.finished_at ? ` · Last sync ${formatDateTime(lastLog.finished_at)}` : ""}
              </span>
              <Button asChild size="sm" variant="secondary" className="shrink-0">
                <Link to="/admin/yocinema">
                  <RefreshCw className="size-3.5" /> Manage
                </Link>
              </Button>
            </div>
          )}
          {axis.data?.connection && (
            <div className="flex w-full flex-wrap items-center gap-2.5 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-xs sm:w-auto sm:gap-3 sm:px-4 sm:text-sm">
              <span
                className={`size-2.5 shrink-0 rounded-full ${axis.data.connection.authenticated ? "bg-success" : "bg-warning"}`}
              />
              <span className="min-w-0 flex-1 break-words">
                Non-Translated API: {axis.data.connection.authenticated ? "Connected" : "Check key"} ·{" "}
                {axis.data.counts.originalsItems} originals, {axis.data.counts.nollywoodItems} Nollywood,{" "}
                {axis.data.counts.sportsLiveMatches} live sports
              </span>
              <Button asChild size="sm" variant="secondary" className="shrink-0">
                <Link to="/admin/non-translated">
                  <Globe className="size-3.5" /> Manage
                </Link>
              </Button>
            </div>
          )}
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-4">
        <Stat label="Registered users" value={data.users} icon={Users} />
        <Stat label="Active subscribers" value={data.active} icon={UserCheck} />
        <Stat label="Expired subscriptions" value={data.expired} icon={UserX} />
        <Stat label="Total revenue" value={formatUGX(data.revenue)} icon={DollarSign} />
      </div>
      <div className="space-y-3">
        <h2 className="text-lg font-semibold tracking-tight text-foreground sm:text-xl">
          Catalogue Preferences
        </h2>
        <div className="grid gap-3 sm:grid-cols-3 sm:gap-4">
          <Stat
            label="Total translated users (SoftWatch)"
            value={data.cataloguePreferences?.translatedUsers ?? 0}
            icon={Languages}
          />
          <Stat
            label="Total non-translated users (YOCINEMA)"
            value={data.cataloguePreferences?.nonTranslatedUsers ?? 0}
            icon={Globe2}
          />
          <Stat
            label="Users with catalogue preferences"
            value={data.cataloguePreferences?.usersWithPreference ?? 0}
            icon={CheckCircle2}
          />
        </div>
      </div>
      <Suspense fallback={<ChartsSkeleton />}>
        <AdminOverviewCharts days={data.days} topMovies={data.top} />
      </Suspense>
      <div className="min-w-0 overflow-hidden rounded-2xl border border-border bg-surface p-4 sm:p-5">
        <h2 className="mb-4 flex items-center gap-2 text-xl sm:text-2xl">
          <Shield className="size-5 text-primary" /> Recent admin audit log
        </h2>
        {data.recentAuditLogs.length === 0 ? (
          <p className="text-sm text-muted-foreground">No privileged admin actions recorded yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-xs sm:text-sm">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3">Time</th>
                  <th className="py-2 pr-3">Admin</th>
                  <th className="py-2 pr-3">Action</th>
                  <th className="py-2 pr-3">Target</th>
                  <th className="py-2">Auth</th>
                </tr>
              </thead>
              <tbody>
                {data.recentAuditLogs.map((log) => (
                  <tr key={log.id} className="border-t border-border">
                    <td className="py-2 pr-3 whitespace-nowrap text-muted-foreground">
                      {formatDateTime(log.created_at)}
                    </td>
                    <td className="py-2 pr-3">{log.actor_email || "Admin"}</td>
                    <td className="py-2 pr-3 font-mono text-xs">{log.action}</td>
                    <td className="py-2 pr-3 font-mono text-xs text-muted-foreground">
                      {log.target_type ? `${log.target_type}:${log.target_id.slice(0, 8)}` : "—"}
                    </td>
                    <td className="py-2 uppercase text-xs text-muted-foreground">{log.aal}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
