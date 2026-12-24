import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Activity,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  KeyRound,
  Lock,
  Play,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Terminal,
  XCircle,
} from "lucide-react";
import {
  DEVELOPER_API_ENDPOINTS,
  DEVELOPER_API_GROUPS,
  DEVELOPER_AUTH_LABELS,
  DEVELOPER_ENV_GROUPS,
  DEVELOPER_TESTABLE_ENDPOINTS,
  buildCurlSnippet,
  buildFetchSnippet,
  type DeveloperAuthScheme,
  type DeveloperEndpointDoc,
  type DeveloperEndpointGroup,
  type DeveloperEndpointMethod,
  type DeveloperTestableEndpointId,
} from "@/lib/admin-api.catalog";
import {
  checkAdminUpstreamStatusFn,
  getAdminDeveloperApiOverviewFn,
  probeAdminDeveloperEndpointFn,
  type DeveloperEndpointProbeResult,
  type UpstreamHealthItem,
} from "@/lib/admin-api.functions";
import { formatDateTime } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Spinner } from "@/components/ms/PageHeader";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_authenticated/admin/api")({
  component: AdminDeveloperApi,
});

function methodBadgeClass(method: DeveloperEndpointMethod): string {
  switch (method) {
    case "GET":
      return "bg-emerald-500/15 text-emerald-400 border-emerald-500/25";
    case "POST":
      return "bg-sky-500/15 text-sky-400 border-sky-500/25";
    case "PUT":
    case "PATCH":
      return "bg-amber-500/15 text-amber-400 border-amber-500/25";
    case "DELETE":
      return "bg-destructive/15 text-destructive border-destructive/25";
  }
}

function authBadgeClass(auth: DeveloperAuthScheme): string {
  switch (auth) {
    case "public":
      return "bg-muted text-muted-foreground";
    case "admin_session":
    case "cron_secret":
    case "webhook_hmac":
      return "bg-primary/15 text-primary";
    default:
      return "bg-amber-500/10 text-amber-300";
  }
}

function upstreamStatusBadge(status: UpstreamHealthItem["status"]) {
  if (status === "online") {
    return <Badge className="bg-success/15 text-success">Online</Badge>;
  }
  if (status === "degraded") {
    return <Badge className="bg-warning/15 text-warning">Degraded</Badge>;
  }
  if (status === "disabled") {
    return <Badge className="bg-muted text-muted-foreground">Disabled</Badge>;
  }
  return <Badge className="bg-destructive/15 text-destructive">Offline</Badge>;
}

function CopyButton({
  value,
  label = "Copy",
  className,
}: {
  value: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success("Copied to clipboard");
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Unable to copy to clipboard");
    }
  };

  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      onClick={() => void handleCopy()}
      className={cn("h-8 gap-1.5 text-xs", className)}
    >
      {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
      {copied ? "Copied" : label}
    </Button>
  );
}

function EndpointCard({
  endpoint,
  baseUrl,
}: {
  endpoint: DeveloperEndpointDoc;
  baseUrl: string;
}) {
  const [open, setOpen] = useState(false);
  const [lang, setLang] = useState<"curl" | "fetch">("curl");

  const snippet = useMemo(
    () => (lang === "curl" ? buildCurlSnippet(baseUrl, endpoint) : buildFetchSnippet(baseUrl, endpoint)),
    [baseUrl, endpoint, lang],
  );

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface/80 transition-colors hover:border-border/90">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center gap-2.5 px-4 py-3 text-left sm:flex-nowrap sm:gap-3"
      >
        <span className="text-muted-foreground">
          {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        </span>
        <span
          className={cn(
            "inline-flex w-16 shrink-0 items-center justify-center rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold",
            methodBadgeClass(endpoint.method),
          )}
        >
          {endpoint.method}
        </span>
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground sm:text-sm">
          {endpoint.path}
        </code>
        <Badge className={cn("shrink-0 text-[11px] font-normal", authBadgeClass(endpoint.auth))}>
          {DEVELOPER_AUTH_LABELS[endpoint.auth]}
        </Badge>
      </button>

      {open && (
        <div className="space-y-4 border-t border-border bg-background/40 px-4 py-4 text-sm">
          <div className="space-y-1">
            <p className="font-medium text-foreground">{endpoint.title}</p>
            <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
              {endpoint.summary}
            </p>
          </div>

          <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-muted-foreground">
            <div>
              <span className="font-medium text-foreground">Group:</span> {endpoint.group}
            </div>
            <div>
              <span className="font-medium text-foreground">Cache-Control:</span>{" "}
              <code className="font-mono text-[11px]">{endpoint.cachePolicy}</code>
            </div>
          </div>

          {endpoint.params && endpoint.params.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Parameters
              </p>
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="w-full min-w-[460px] text-xs">
                  <thead className="bg-surface text-left text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2">Name</th>
                      <th className="px-3 py-2">In</th>
                      <th className="px-3 py-2">Type</th>
                      <th className="px-3 py-2">Description</th>
                    </tr>
                  </thead>
                  <tbody>
                    {endpoint.params.map((p) => (
                      <tr key={`${p.in}-${p.name}`} className="border-t border-border">
                        <td className="px-3 py-2 font-mono text-foreground">
                          {p.name}
                          {p.required && <span className="ml-1 text-destructive">*</span>}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">{p.in}</td>
                        <td className="px-3 py-2 font-mono text-muted-foreground">{p.type}</td>
                        <td className="px-3 py-2 text-muted-foreground">{p.description}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Response Shape
            </p>
            <pre className="overflow-x-auto rounded-lg border border-border bg-surface p-3 font-mono text-xs text-muted-foreground">
              {endpoint.responseShape}
            </pre>
          </div>

          {endpoint.notes && (
            <p className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-muted-foreground">
              {endpoint.notes}
            </p>
          )}

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-lg border border-border bg-surface p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setLang("curl")}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-medium transition-colors",
                    lang === "curl"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  cURL
                </button>
                <button
                  type="button"
                  onClick={() => setLang("fetch")}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-medium transition-colors",
                    lang === "fetch"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  JavaScript
                </button>
              </div>
              <CopyButton value={snippet} label="Copy snippet" />
            </div>
            <pre className="overflow-x-auto rounded-lg border border-border bg-black/50 p-3 font-mono text-xs leading-relaxed text-zinc-200">
              {snippet}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}

function AdminDeveloperApi() {
  const fetchOverview = useServerFn(getAdminDeveloperApiOverviewFn);
  const runProbe = useServerFn(probeAdminDeveloperEndpointFn);
  const checkUpstreams = useServerFn(checkAdminUpstreamStatusFn);

  const [search, setSearch] = useState("");
  const [groupFilter, setGroupFilter] = useState<"All" | DeveloperEndpointGroup>("All");
  const [selectedTestId, setSelectedTestId] = useState<DeveloperTestableEndpointId>("mobile_health");
  const [probeResult, setProbeResult] = useState<DeveloperEndpointProbeResult | null>(null);
  const [upstreamResults, setUpstreamResults] = useState<UpstreamHealthItem[] | null>(null);

  const overviewQuery = useQuery({
    queryKey: ["admin-developer-api"],
    queryFn: () => fetchOverview(),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const probeMut = useMutation({
    mutationFn: (endpointId: DeveloperTestableEndpointId) => runProbe({ data: { endpointId } }),
    onSuccess: (res) => {
      setProbeResult(res);
      if (res.ok) {
        toast.success(`HTTP ${res.status} in ${res.latencyMs}ms`);
      } else {
        toast.warning(`Returned HTTP ${res.status || "ERR"}`);
      }
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const upstreamMut = useMutation({
    mutationFn: () => checkUpstreams(),
    onSuccess: (items) => {
      setUpstreamResults(items);
      const online = items.filter((i) => i.status === "online").length;
      toast.success(`Upstream check finished — ${online}/${items.length} online`);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const filteredEndpoints = useMemo(() => {
    const q = search.trim().toLowerCase();
    return DEVELOPER_API_ENDPOINTS.filter((ep) => {
      if (groupFilter !== "All" && ep.group !== groupFilter) return false;
      if (!q) return true;
      return (
        ep.path.toLowerCase().includes(q) ||
        ep.title.toLowerCase().includes(q) ||
        ep.summary.toLowerCase().includes(q) ||
        ep.method.toLowerCase().includes(q) ||
        ep.group.toLowerCase().includes(q)
      );
    });
  }, [search, groupFilter]);

  if (overviewQuery.isLoading) return <Spinner />;

  if (overviewQuery.isError || !overviewQuery.data) {
    return (
      <div className="space-y-4">
        <h1 className="text-3xl sm:text-5xl">Developer API</h1>
        <div className="rounded-2xl border border-destructive/40 bg-destructive/10 p-5 text-sm text-foreground">
          <p className="font-medium">Unable to load Developer API console.</p>
          <p className="mt-1 text-muted-foreground">
            {overviewQuery.error instanceof Error
              ? overviewQuery.error.message
              : "Admin permissions are required to view this page."}
          </p>
          <Button
            size="sm"
            variant="secondary"
            className="mt-4"
            onClick={() => void overviewQuery.refetch()}
          >
            <RefreshCw className="size-4" /> Retry
          </Button>
        </div>
      </div>
    );
  }

  const overview = overviewQuery.data;
  const selectedEndpoint = DEVELOPER_TESTABLE_ENDPOINTS.find((e) => e.id === selectedTestId)!;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="flex items-center gap-3 text-3xl sm:text-5xl">
              <Code2 className="size-7 text-primary sm:size-9" />
              Developer API
            </h1>
            <Badge className="gap-1 bg-primary/15 text-primary">
              <Lock className="size-3" /> Admin Only
            </Badge>
          </div>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Internal API reference, read-only endpoint tester, authentication specs, and live
            upstream health checks. Protected by server-side admin role verification.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={upstreamMut.isPending}
            onClick={() => upstreamMut.mutate()}
          >
            <Activity className={cn("size-4", upstreamMut.isPending && "animate-pulse")} />
            {upstreamMut.isPending ? "Checking…" : "Run Upstream Check"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={overviewQuery.isFetching}
            onClick={() => void overviewQuery.refetch()}
          >
            <RefreshCw className={cn("size-4", overviewQuery.isFetching && "animate-spin")} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Base URL & Runtime Summary */}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-2xl border border-border bg-surface p-4 md:col-span-2">
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            API Base URL
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-lg border border-border bg-background/60 px-3 py-1.5 font-mono text-xs text-foreground sm:text-sm">
              {overview.baseUrl}
            </code>
            <CopyButton value={overview.baseUrl} label="Copy URL" />
          </div>
        </div>

        <div className="rounded-2xl border border-border bg-surface p-4">
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            SoftWatch Index
          </p>
          <p className="mt-1.5 font-display text-3xl text-foreground">
            {overview.softwatchIndex.movies.toLocaleString()}
          </p>
          <p className="text-xs text-muted-foreground">
            movies · {overview.softwatchIndex.series.toLocaleString()} series ·{" "}
            {overview.softwatchIndex.episodes.toLocaleString()} eps
          </p>
        </div>

        <div className="rounded-2xl border border-border bg-surface p-4">
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            Routing Mode
          </p>
          <p className="mt-1.5 text-base font-semibold text-foreground">
            {overview.flags.softwatchBackupPrimary ? "SoftWatch Backup Primary" : "Munowatch Primary"}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Axis Originals: {overview.flags.axisNonTranslatedEnabled ? "Enabled" : "Disabled"} ·
            Legacy YoCinema: {overview.flags.legacyYocinemaDisconnected ? "Disconnected" : "Connected"}
          </p>
        </div>
      </div>

      {/* Live Upstream Health Check Results */}
      {upstreamResults && (
        <div className="space-y-3 rounded-2xl border border-border bg-surface p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <Server className="size-4 text-primary" /> Live Upstream Provider Status
            </h2>
            <span className="text-xs text-muted-foreground">
              Checked {formatDateTime(upstreamResults[0]?.checkedAt ?? new Date().toISOString())}
            </span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {upstreamResults.map((item) => (
              <div
                key={item.id}
                className="flex flex-col gap-1.5 rounded-xl border border-border bg-background/40 p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{item.name}</span>
                  <div className="flex items-center gap-2">
                    {item.latencyMs !== null && (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {item.latencyMs}ms
                      </span>
                    )}
                    {upstreamStatusBadge(item.status)}
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{item.role}</p>
                <p className="text-xs text-foreground/85">{item.summary}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Main Tabs */}
      <Tabs defaultValue="endpoints" className="space-y-4">
        <TabsList className="flex h-auto w-full flex-wrap justify-start gap-1 bg-surface p-1 sm:w-fit">
          <TabsTrigger value="endpoints" className="gap-1.5">
            <Code2 className="size-3.5" /> Endpoints ({DEVELOPER_API_ENDPOINTS.length})
          </TabsTrigger>
          <TabsTrigger value="tester" className="gap-1.5">
            <Terminal className="size-3.5" /> API Tester
          </TabsTrigger>
          <TabsTrigger value="auth" className="gap-1.5">
            <KeyRound className="size-3.5" /> Auth &amp; Security
          </TabsTrigger>
          <TabsTrigger value="env" className="gap-1.5">
            <ShieldCheck className="size-3.5" /> Environment
          </TabsTrigger>
        </TabsList>

        {/* Endpoints Tab */}
        <TabsContent value="endpoints" className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[220px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search endpoints, paths, or methods…"
                className="pl-9"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(["All", ...DEVELOPER_API_GROUPS] as const).map((group) => (
                <button
                  key={group}
                  type="button"
                  onClick={() => setGroupFilter(group)}
                  className={cn(
                    "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
                    groupFilter === group
                      ? "border-primary bg-primary/15 text-primary"
                      : "border-border bg-surface text-muted-foreground hover:text-foreground",
                  )}
                >
                  {group}
                </button>
              ))}
            </div>
          </div>

          {filteredEndpoints.length === 0 ? (
            <div className="rounded-xl border border-border bg-surface p-8 text-center text-sm text-muted-foreground">
              No endpoints match your filter.
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredEndpoints.map((ep) => (
                <EndpointCard key={ep.id} endpoint={ep} baseUrl={overview.baseUrl} />
              ))}
            </div>
          )}
        </TabsContent>

        {/* Tester Tab */}
        <TabsContent value="tester" className="space-y-4">
          <div className="rounded-2xl border border-border bg-surface p-4 sm:p-5">
            <div className="space-y-1">
              <h2 className="text-lg font-semibold">Safe Endpoint Tester</h2>
              <p className="text-xs text-muted-foreground sm:text-sm">
                Runs server-side read-only GET probes against an allowlist of internal MovieStream
                routes. Secrets are automatically redacted from previews and every run is audit-logged.
              </p>
            </div>

            <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {DEVELOPER_TESTABLE_ENDPOINTS.map((ep) => (
                <button
                  key={ep.id}
                  type="button"
                  onClick={() => setSelectedTestId(ep.id)}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors",
                    selectedTestId === ep.id
                      ? "border-primary bg-primary/10"
                      : "border-border bg-background/40 hover:border-border/80",
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">{ep.label}</span>
                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-400">
                      GET
                    </span>
                  </div>
                  <code className="max-w-full truncate font-mono text-[11px] text-primary">
                    {ep.path}
                  </code>
                  <p className="text-[11px] leading-snug text-muted-foreground">{ep.description}</p>
                </button>
              ))}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-border bg-background/40 p-3">
              <span className="rounded-md border border-emerald-500/25 bg-emerald-500/15 px-2 py-0.5 font-mono text-xs font-semibold text-emerald-400">
                GET
              </span>
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground sm:text-sm">
                {overview.baseUrl}
                {selectedEndpoint.path}
              </code>
              <Button
                variant="hero"
                size="sm"
                disabled={probeMut.isPending}
                onClick={() => probeMut.mutate(selectedTestId)}
              >
                <Play className="size-3.5 fill-current" />
                {probeMut.isPending ? "Sending…" : "Send Request"}
              </Button>
            </div>

            {probeResult && (
              <div className="mt-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <Badge
                      className={
                        probeResult.ok
                          ? "bg-success/15 text-success"
                          : "bg-destructive/15 text-destructive"
                      }
                    >
                      HTTP {probeResult.status || "ERR"}
                    </Badge>
                    <span className="font-mono text-muted-foreground">
                      {probeResult.latencyMs}ms
                    </span>
                    <span className="font-mono text-muted-foreground">
                      {probeResult.contentType}
                    </span>
                    {probeResult.cacheControl && (
                      <span className="truncate font-mono text-muted-foreground">
                        Cache: {probeResult.cacheControl}
                      </span>
                    )}
                  </div>
                  <CopyButton value={probeResult.bodyPreview} label="Copy JSON" />
                </div>
                <pre className="max-h-[420px] overflow-auto rounded-xl border border-border bg-black/60 p-4 font-mono text-xs leading-relaxed text-zinc-200">
                  {probeResult.bodyPreview}
                </pre>
              </div>
            )}
          </div>
        </TabsContent>

        {/* Auth & Security Tab */}
        <TabsContent value="auth" className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2 rounded-2xl border border-border bg-surface p-5">
              <h3 className="text-base font-semibold">Client Bearer Authentication</h3>
              <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
                Protected web and mobile routes accept a verified Supabase user access token in
                the <code className="font-mono text-foreground">Authorization</code> header. Mobile
                stream, account, device, and payment routes also require{" "}
                <code className="font-mono text-foreground">X-Device-Id</code>.
              </p>
              <pre className="overflow-x-auto rounded-lg border border-border bg-black/50 p-3 font-mono text-xs text-zinc-200">
{`Authorization: Bearer YOUR_ACCESS_TOKEN
X-Device-Id: YOUR_REGISTERED_DEVICE_ID`}
              </pre>
            </div>

            <div className="space-y-2 rounded-2xl border border-border bg-surface p-5">
              <h3 className="text-base font-semibold">Signed Media &amp; Download Tickets</h3>
              <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
                Playback proxies (<code className="font-mono text-foreground">/api/munowatch/play</code>)
                and branded MP4 downloads (<code className="font-mono text-foreground">/api/download</code>)
                require short-lived HMAC-signed <code className="font-mono text-foreground">ticket</code>{" "}
                query tokens generated server-side after entitlement checks.
              </p>
            </div>

            <div className="space-y-2 rounded-2xl border border-border bg-surface p-5">
              <h3 className="text-base font-semibold">Cron &amp; Webhook Verification</h3>
              <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
                Scheduled endpoints under <code className="font-mono text-foreground">/api/cron/*</code>{" "}
                require <code className="font-mono text-foreground">Authorization: Bearer &lt;CRON_SECRET&gt;</code>.
                Payment webhooks verify HMAC signatures before updating subscriptions.
              </p>
            </div>

            <div className="space-y-2 rounded-2xl border border-border bg-surface p-5">
              <h3 className="text-base font-semibold">Admin Console Guard</h3>
              <p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
                This Developer API section is enforced both in route guards and on every backend
                handler via <code className="font-mono text-foreground">requireAdminAccess</code>.
                Non-admin users are redirected away and server calls reject with HTTP 403.
              </p>
            </div>
          </div>
        </TabsContent>

        {/* Environment Tab (Boolean presence ONLY — never displays secret values) */}
        <TabsContent value="env" className="space-y-4">
          <div className="rounded-xl border border-primary/20 bg-primary/5 px-4 py-3 text-xs text-muted-foreground">
            Only configuration presence is shown below. Secret values, API keys, and credentials
            stay strictly on the server and are never sent to the browser.
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            {DEVELOPER_ENV_GROUPS.map((group) => (
              <div
                key={group.label}
                className="space-y-3 rounded-2xl border border-border bg-surface p-5"
              >
                <div>
                  <h3 className="text-base font-semibold">{group.label}</h3>
                  <p className="text-xs text-muted-foreground">{group.description}</p>
                </div>
                <div className="space-y-2">
                  {group.keys.map((key) => {
                    const set = Boolean(overview.envPresence[key]);
                    return (
                      <div
                        key={key}
                        className="flex items-center justify-between gap-3 rounded-lg border border-border bg-background/40 px-3 py-2 text-xs"
                      >
                        <code className="truncate font-mono text-foreground">{key}</code>
                        {set ? (
                          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-success">
                            <CheckCircle2 className="size-3.5" /> Configured
                          </span>
                        ) : (
                          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-muted-foreground">
                            <XCircle className="size-3.5" /> Not set
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
