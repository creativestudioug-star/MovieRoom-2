import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  ExternalLink,
  Film,
  Globe,
  RefreshCw,
  ServerCrash,
  Sparkles,
  Trash2,
  Trophy,
  Wifi,
  WifiOff,
  Zap,
} from "lucide-react";
import {
  clearAxisAdminCacheFn,
  getAxisAdminDashboardFn,
  testAxisAdminEndpointsFn,
  type AxisAdminDashboardData,
} from "@/lib/yocinema-axis.functions";
import { formatDateTime } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ms/PageHeader";

export const Route = createFileRoute("/_authenticated/admin/non-translated")({
  component: AdminNonTranslatedApi,
});

function formatTtl(ms: number): string {
  if (ms >= 60 * 60_000) return `${Math.round(ms / (60 * 60_000))}h`;
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 1_000)}s`;
}

function EndpointStatusPill({ ok, status }: { ok: boolean; status: number }) {
  if (ok) {
    return <Badge className="bg-success/15 text-success">HTTP {status}</Badge>;
  }
  const cls =
    status === 429 || status === 503
      ? "bg-warning/15 text-warning"
      : "bg-destructive/15 text-destructive";
  return <Badge className={cls}>HTTP {status || "ERR"}</Badge>;
}

function AdminNonTranslatedApi() {
  const qc = useQueryClient();
  const fetchDash = useServerFn(getAxisAdminDashboardFn);
  const runProbe = useServerFn(testAxisAdminEndpointsFn);
  const clearCache = useServerFn(clearAxisAdminCacheFn);

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["admin-non-translated"],
    queryFn: () => fetchDash(),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });

  const probeMut = useMutation({
    mutationFn: () => runProbe(),
    onSuccess: (fresh: AxisAdminDashboardData) => {
      qc.setQueryData(["admin-non-translated"], fresh);
      const okCount = fresh.endpoints.filter((e) => e.ok).length;
      if (fresh.connection.authenticated) {
        toast.success(`Live probe complete — ${okCount}/${fresh.endpoints.length} endpoints healthy.`);
      } else {
        toast.error(fresh.connection.message || "Some Non-Translated API endpoints failed.");
      }
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const clearCacheMut = useMutation({
    mutationFn: () => clearCache(),
    onSuccess: () => {
      toast.success("Non-Translated API catalog and stream caches cleared.");
      qc.invalidateQueries({ queryKey: ["admin-non-translated"] });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  if (isLoading) return <Spinner />;

  if (isError || !data || !data.connection) {
    const errMsg =
      error instanceof Error ? error.message : "Could not load Non-Translated API status.";
    return (
      <div className="space-y-4">
        <h1 className="text-3xl sm:text-5xl">Non-Translated API</h1>
        <div className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-destructive/40 bg-destructive/10 p-4 text-sm sm:p-5">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <ServerCrash className="mt-0.5 size-5 shrink-0 text-destructive" />
            <div className="min-w-0">
              <p className="font-semibold text-foreground">
                Unable to load Non-Translated API dashboard
              </p>
              <p className="mt-1 break-words text-muted-foreground">{errMsg}</p>
            </div>
          </div>
          <Button variant="secondary" size="sm" disabled={isFetching} onClick={() => refetch()}>
            <RefreshCw className={isFetching ? "animate-spin" : ""} /> Retry
          </Button>
        </div>
      </div>
    );
  }

  const { connection, counts, endpoints, cache, telemetry, allowedMediaHosts } = data;
  const totalCacheEntries = cache.catalog.entries + cache.stream.entries;
  const totalCacheLookups =
    cache.catalog.hits +
    cache.catalog.staleHits +
    cache.catalog.misses +
    cache.stream.hits +
    cache.stream.staleHits +
    cache.stream.misses;
  const totalCacheHits =
    cache.catalog.hits + cache.catalog.staleHits + cache.stream.hits + cache.stream.staleHits;
  const hitRatePct =
    totalCacheLookups > 0 ? Math.round((totalCacheHits / totalCacheLookups) * 100) : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-3xl sm:text-5xl">Non-Translated API</h1>
            <Badge className="bg-primary/15 text-primary">YoCinema Axis</Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            Separate live API dashboard for Originals (Non-Translated), Nollywood, and Live Sports —
            independent from the Translated (VJ) YOCINEMA catalogue sync.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" asChild>
            <Link to="/admin/yocinema">
              <RefreshCw className="size-3.5" /> Translated API
            </Link>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={clearCacheMut.isPending}
            onClick={() => clearCacheMut.mutate()}
          >
            <Trash2 className="size-3.5" />
            {clearCacheMut.isPending ? "Clearing…" : "Clear Cache"}
          </Button>
          <Button
            variant="hero"
            size="sm"
            disabled={probeMut.isPending || isFetching}
            onClick={() => probeMut.mutate()}
          >
            <Activity className={probeMut.isPending ? "animate-spin" : ""} />
            {probeMut.isPending ? "Testing Endpoints…" : "Test All Endpoints"}
          </Button>
        </div>
      </div>

      {/* Live Connection Status Banner */}
      <div
        className={`flex flex-wrap items-center justify-between gap-4 rounded-2xl border p-4 sm:p-5 ${
          connection.authenticated
            ? "border-success/35 bg-success/10"
            : connection.configured
              ? "border-warning/40 bg-warning/10"
              : "border-destructive/40 bg-destructive/10"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {connection.authenticated ? (
            <Wifi className="mt-0.5 size-5 shrink-0 text-success" />
          ) : (
            <WifiOff className="mt-0.5 size-5 shrink-0 text-destructive" />
          )}
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-semibold text-foreground">
                {connection.authenticated
                  ? "Non-Translated API Connected"
                  : connection.configured
                    ? "Non-Translated API Issue"
                    : "API Key Not Configured"}
              </p>
              <Badge variant="outline" className="font-mono text-[11px]">
                {connection.baseUrl}
              </Badge>
            </div>
            <p className="break-words text-sm text-muted-foreground">{connection.message}</p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-xs text-muted-foreground">
              <span>
                Auth Secret:{" "}
                <strong className="font-mono text-foreground">{connection.keySource}</strong>
              </span>
              {connection.latencyMs != null && (
                <span>
                  Avg Latency:{" "}
                  <strong className="text-foreground">{connection.latencyMs} ms</strong>
                </span>
              )}
              <span>Checked: {formatDateTime(connection.checkedAt)}</span>
            </div>
          </div>
        </div>
        <Button variant="secondary" size="sm" disabled={isFetching} onClick={() => refetch()}>
          <RefreshCw className={`size-3.5 ${isFetching ? "animate-spin" : ""}`} /> Refresh
        </Button>
      </div>

      {/* Live Catalog & Cache Stats */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>Originals Feed</span>
            <Globe className="size-4 text-primary" />
          </div>
          <p className="mt-2 font-display text-3xl sm:text-4xl">{counts.originalsItems}</p>
          <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {counts.originalsBanners} banners · {counts.originalsSections} sections
            </span>
            <Link to="/originals" className="inline-flex items-center gap-1 text-primary hover:underline">
              Open <ExternalLink className="size-3" />
            </Link>
          </div>
        </div>

        <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>Nollywood Feed</span>
            <Sparkles className="size-4 text-primary" />
          </div>
          <p className="mt-2 font-display text-3xl sm:text-4xl">{counts.nollywoodItems}</p>
          <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {counts.nollywoodBanners} banners · {counts.nollywoodSections} sections
            </span>
            <Link to="/nollywood" className="inline-flex items-center gap-1 text-primary hover:underline">
              Open <ExternalLink className="size-3" />
            </Link>
          </div>
        </div>

        <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>Live Sports</span>
            <Trophy className="size-4 text-primary" />
          </div>
          <p className="mt-2 font-display text-3xl sm:text-4xl">{counts.sportsLiveMatches}</p>
          <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
            <span>{counts.sportsLeagues} leagues indexed</span>
            <Link to="/sports" className="inline-flex items-center gap-1 text-primary hover:underline">
              Open <ExternalLink className="size-3" />
            </Link>
          </div>
        </div>

        <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>Server SWR Cache</span>
            <Zap className="size-4 text-primary" />
          </div>
          <p className="mt-2 font-display text-3xl sm:text-4xl">{totalCacheEntries}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {hitRatePct}% hit rate · {counts.genres} genres · {counts.countries} countries
          </p>
        </div>
      </div>

      {/* Live Endpoint Diagnostics Table */}
      <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-xl sm:text-2xl">
              <Film className="size-5 text-primary" /> Endpoint Health & Latency
            </h2>
            <p className="text-xs text-muted-foreground">
              Live status across Non-Translated Originals, Nollywood, Browse Filters, and Sports APIs.
            </p>
          </div>
          <Badge variant="outline" className="font-mono text-xs">
            {telemetry.totalRequests} requests · {telemetry.failedRequests} failed
          </Badge>
        </div>

        {endpoints.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Configure <code className="font-mono">YOCINEMA_API_KEY</code> in server environment
            secrets to test endpoints.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] text-xs sm:text-sm">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3">Service</th>
                  <th className="py-2 pr-3">Endpoint</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Latency</th>
                  <th className="py-2">Live Payload</th>
                </tr>
              </thead>
              <tbody>
                {endpoints.map((ep) => (
                  <tr key={ep.id} className="border-t border-border">
                    <td className="py-2.5 pr-3 font-medium">{ep.label}</td>
                    <td className="py-2.5 pr-3 font-mono text-xs text-muted-foreground">
                      {ep.endpoint}
                    </td>
                    <td className="py-2.5 pr-3">
                      <EndpointStatusPill ok={ep.ok} status={ep.status} />
                    </td>
                    <td className="py-2.5 pr-3 font-mono text-xs">{ep.latencyMs} ms</td>
                    <td className="py-2.5 text-muted-foreground">
                      {ep.ok ? ep.summary : <span className="text-destructive">{ep.error}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Cache & Architecture Configuration */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <h2 className="mb-3 flex items-center gap-2 text-xl">
            <Clock className="size-5 text-primary" /> Cache TTL Policy
          </h2>
          <p className="mb-4 text-xs text-muted-foreground">
            Non-Translated content is served directly on demand with server-side SWR caching so it
            never mixes with your Translated (VJ) database rows.
          </p>
          <dl className="grid grid-cols-2 gap-2.5 text-xs sm:text-sm">
            <div className="rounded-lg border border-border/70 bg-background/40 p-2.5">
              <dt className="text-muted-foreground">Home / Browse / Search</dt>
              <dd className="mt-0.5 font-mono font-semibold">{formatTtl(cache.ttls.homeMs)}</dd>
            </div>
            <div className="rounded-lg border border-border/70 bg-background/40 p-2.5">
              <dt className="text-muted-foreground">Title Details & Captions</dt>
              <dd className="mt-0.5 font-mono font-semibold">{formatTtl(cache.ttls.detailsMs)}</dd>
            </div>
            <div className="rounded-lg border border-border/70 bg-background/40 p-2.5">
              <dt className="text-muted-foreground">Playable Stream URLs</dt>
              <dd className="mt-0.5 font-mono font-semibold">{formatTtl(cache.ttls.streamMs)}</dd>
            </div>
            <div className="rounded-lg border border-border/70 bg-background/40 p-2.5">
              <dt className="text-muted-foreground">Live Sports / Events</dt>
              <dd className="mt-0.5 font-mono font-semibold">
                {formatTtl(cache.ttls.sportsLiveMs)} / {formatTtl(cache.ttls.sportsEventMs)}
              </dd>
            </div>
          </dl>
        </div>

        <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <h2 className="mb-3 flex items-center gap-2 text-xl">
            <Database className="size-5 text-primary" /> Separation & Security Rules
          </h2>
          <ul className="space-y-2 text-xs text-muted-foreground sm:text-sm">
            <li className="flex items-start gap-2">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
              <span>
                <strong className="text-foreground">Separate from Translated DB:</strong> Originals,
                Nollywood, and Sports never modify your Translated VJ <code className="font-mono">movies</code>{" "}
                or <code className="font-mono">series</code> tables.
              </span>
            </li>
            <li className="flex items-start gap-2">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
              <span>
                <strong className="text-foreground">Shared Server Key:</strong> Authenticated
                server-side via <code className="font-mono">YOCINEMA_API_KEY</code>.
              </span>
            </li>
            <li className="flex items-start gap-2">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
              <span>
                <strong className="text-foreground">Allowed Media Proxy Hosts:</strong>{" "}
                <span className="font-mono">{allowedMediaHosts.join(", ")}</span>
              </span>
            </li>
          </ul>
        </div>
      </div>

      {/* Recent API Errors */}
      <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
        <h2 className="mb-3 flex items-center gap-2 text-xl">
          <AlertTriangle className="size-5 text-primary" /> Recent Non-Translated API Errors
        </h2>
        {telemetry.recentErrors.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-success">
            <CheckCircle2 className="size-4" />
            <span>No Non-Translated API errors recorded since server startup.</span>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-xs sm:text-sm">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-2 pr-3">Time</th>
                  <th className="py-2 pr-3">HTTP</th>
                  <th className="py-2 pr-3">Endpoint</th>
                  <th className="py-2">Message</th>
                </tr>
              </thead>
              <tbody>
                {telemetry.recentErrors.map((err, i) => (
                  <tr key={`${err.timestamp}-${i}`} className="border-t border-border">
                    <td className="py-2 pr-3 whitespace-nowrap text-muted-foreground">
                      {formatDateTime(err.timestamp)}
                    </td>
                    <td className="py-2 pr-3">
                      <EndpointStatusPill ok={false} status={err.status} />
                    </td>
                    <td className="py-2 pr-3 font-mono text-xs text-muted-foreground">
                      {err.endpoint}
                    </td>
                    <td className="py-2 break-words text-destructive">{err.message}</td>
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
