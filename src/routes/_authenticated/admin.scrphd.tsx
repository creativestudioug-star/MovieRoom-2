import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  CheckCircle2,
  ExternalLink,
  FlaskConical,
  Globe,
  KeyRound,
  Layers,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  getAdminScrpHdDashboardFn,
  testAdminScrpHdConnectionFn,
  updateAdminScrpHdConfigFn,
} from "@/lib/scrphd.functions";

const DEFAULT_SCRPHD_BASE_URL = "https://screenscapeapi.dev";

export const Route = createFileRoute("/_authenticated/admin/scrphd")({
  head: () => ({
    meta: [{ title: "Scrp HD Provider — Admin — MovieStream" }],
  }),
  component: AdminScrpHdPage,
});

type TestResultState = Awaited<ReturnType<typeof testAdminScrpHdConnectionFn>>;

function AdminScrpHdPage() {
  const queryClient = useQueryClient();
  const fetchDashboard = useServerFn(getAdminScrpHdDashboardFn);
  const saveConfig = useServerFn(updateAdminScrpHdConfigFn);
  const runTest = useServerFn(testAdminScrpHdConnectionFn);

  const dashboard = useQuery({
    queryKey: ["admin-scrphd-dashboard"],
    queryFn: () => fetchDashboard(),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });

  const [enabled, setEnabled] = useState(true);
  const [movieEnabled, setMovieEnabled] = useState(true);
  const [tvEnabled, setTvEnabled] = useState(true);
  const [downloadsEnabled, setDownloadsEnabled] = useState(true);
  const [baseUrlInput, setBaseUrlInput] = useState(DEFAULT_SCRPHD_BASE_URL);

  // Live provider tester state
  const [testProvider, setTestProvider] = useState("castel");
  const [testType, setTestType] = useState<"movie" | "tv">("movie");
  const [testTmdbId, setTestTmdbId] = useState("550");
  const [testQuery, setTestQuery] = useState("");
  const [testResult, setTestResult] = useState<TestResultState | null>(null);

  useEffect(() => {
    const cfg = dashboard.data?.config;
    if (!cfg) return;
    setEnabled(cfg.enabled);
    setMovieEnabled(cfg.movieEnabled);
    setTvEnabled(cfg.tvEnabled);
    setDownloadsEnabled(cfg.downloadsEnabled);
    setBaseUrlInput(cfg.baseUrl || DEFAULT_SCRPHD_BASE_URL);
  }, [dashboard.data?.config]);

  const saveMutation = useMutation({
    mutationFn: () =>
      saveConfig({
        data: {
          enabled,
          movieEnabled,
          tvEnabled,
          downloadsEnabled,
          baseUrl: baseUrlInput.trim() || DEFAULT_SCRPHD_BASE_URL,
        },
      }),
    onSuccess: (updated) => {
      toast.success(
        updated.enabled
          ? `Scrp HD saved (${updated.baseUrl})`
          : "Scrp HD provider disabled",
      );
      void queryClient.invalidateQueries({ queryKey: ["admin-scrphd-dashboard"] });
      void queryClient.invalidateQueries({ queryKey: ["scrphd-config"] });
      void queryClient.invalidateQueries({ queryKey: ["scrphd-public-config"] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to save Scrp HD configuration.");
    },
  });

  const testMutation = useMutation({
    mutationFn: () => {
      const parsedTmdb = Number(testTmdbId.trim());
      return runTest({
        data: {
          provider: testProvider,
          ...(testProvider === "castel"
            ? {
                type: testType,
                ...(Number.isInteger(parsedTmdb) && parsedTmdb > 0 ? { tmdbId: parsedTmdb } : {}),
              }
            : testQuery.trim()
              ? { query: testQuery.trim() }
              : {}),
        },
      });
    },
    onSuccess: (res) => {
      setTestResult(res);
      if (res.ok) {
        toast.success(
          `Scrp HD (${res.provider}) responded in ${res.latencyMs}ms with ${res.itemCount} result(s).`,
        );
      } else {
        toast.error(res.error || "Scrp HD endpoint test failed.");
      }
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to test Scrp HD connection.");
    },
  });

  const cfg = dashboard.data?.config;
  const providers = dashboard.data?.providers ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-display text-3xl tracking-wide text-foreground">
              Scrp HD Provider
            </h1>
            <Badge variant={enabled ? "default" : "secondary"}>
              {enabled ? "Enabled" : "Disabled"}
            </Badge>
            <Badge
              variant="outline"
              className={
                cfg?.apiKeyConfigured
                  ? "border-emerald-500/40 text-emerald-400"
                  : "border-amber-500/40 text-amber-400"
              }
            >
              {cfg?.apiKeyConfigured ? "Server Key Configured" : "SCRAPERAPI_KEY Not Set"}
            </Badge>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Manage Scrp HD multi-source catalog browsing, direct TMDB stream extraction (Castel),
            and host extractors using server-side authentication.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <Link to="/scrphd">
              <ExternalLink className="size-4" />
              Open Scrp HD
            </Link>
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void dashboard.refetch()}
            disabled={dashboard.isFetching}
          >
            <RefreshCw className={`size-4 ${dashboard.isFetching ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Overview metric cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <KeyRound className="size-4 text-primary" />
              Server Credential
            </CardDescription>
            <CardTitle className="text-xl">
              {cfg ? (cfg.apiKeyConfigured ? "Active (Server Env)" : "Not Configured") : "—"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">
              Set <code className="text-[11px]">SCRAPERAPI_KEY</code> in server secrets. Keys are
              never exposed to client browsers.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <Globe className="size-4 text-primary" />
              API Base Origin
            </CardDescription>
            <CardTitle className="truncate text-lg">
              {cfg?.baseUrl ?? DEFAULT_SCRPHD_BASE_URL}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">
              Public HTTPS origin validated against private/loopback network targets.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <Layers className="size-4 text-primary" />
              Catalog Providers
            </CardDescription>
            <CardTitle className="text-2xl">{providers.length || 11} Sources</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">
              Allowlisted Movie &amp; TV catalog sources plus Castel TMDB direct extractor.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription className="flex items-center gap-1.5">
              <ShieldCheck className="size-4 text-primary" />
              Safety Policy
            </CardDescription>
            <CardTitle className="text-xl">Movies &amp; TV Only</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">
              Adult routes and limited downloader routes are blocked at the server gateway.
            </p>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Provider Configuration */}
        <Card>
          <CardHeader>
            <CardTitle>Provider Configuration</CardTitle>
            <CardDescription>
              Saved in Supabase <code className="text-xs">playback_provider_settings</code>{" "}
              (provider_name = &apos;scrphd&apos;).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="flex items-center justify-between gap-4 rounded-lg border border-border/70 p-3.5">
              <div>
                <Label htmlFor="scrphd-enabled" className="text-sm font-medium">
                  Enable Scrp HD Provider
                </Label>
                <p className="text-xs text-muted-foreground">
                  Allow users to browse Scrp HD and select it in the player source switcher.
                </p>
              </div>
              <Switch id="scrphd-enabled" checked={enabled} onCheckedChange={setEnabled} />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 p-3.5">
                <div>
                  <Label htmlFor="scrphd-movie-enabled" className="text-sm font-medium">
                    Movie Playback
                  </Label>
                  <p className="text-xs text-muted-foreground">Catalog &amp; TMDB movie streams</p>
                </div>
                <Switch
                  id="scrphd-movie-enabled"
                  checked={movieEnabled}
                  onCheckedChange={setMovieEnabled}
                />
              </div>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 p-3.5">
                <div>
                  <Label htmlFor="scrphd-tv-enabled" className="text-sm font-medium">
                    TV Show Playback
                  </Label>
                  <p className="text-xs text-muted-foreground">Seasons &amp; episode streams</p>
                </div>
                <Switch
                  id="scrphd-tv-enabled"
                  checked={tvEnabled}
                  onCheckedChange={setTvEnabled}
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 rounded-lg border border-border/70 p-3.5">
              <div>
                <Label htmlFor="scrphd-downloads-enabled" className="text-sm font-medium">
                  Allow Download Mirrors
                </Label>
                <p className="text-xs text-muted-foreground">
                  Include extracted direct file links when sources expose download mirrors.
                </p>
              </div>
              <Switch
                id="scrphd-downloads-enabled"
                checked={downloadsEnabled}
                onCheckedChange={setDownloadsEnabled}
              />
            </div>

            <div className="space-y-2 rounded-lg border border-border/70 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="scrphd-base-url" className="text-sm font-medium">
                  Scrp HD Upstream Base URL (HTTPS)
                </Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => setBaseUrlInput(DEFAULT_SCRPHD_BASE_URL)}
                >
                  Reset to default
                </Button>
              </div>
              <Input
                id="scrphd-base-url"
                value={baseUrlInput}
                onChange={(e) => setBaseUrlInput(e.target.value)}
                placeholder={DEFAULT_SCRPHD_BASE_URL}
              />
              <p className="text-xs text-muted-foreground">
                Must be a public HTTPS origin (e.g.{" "}
                <code className="text-[11px]">{DEFAULT_SCRPHD_BASE_URL}</code>). Falls back to{" "}
                <code className="text-[11px]">SCRAPERAPI_BASE_URL</code> env var when blank.
              </p>
            </div>

            <div className="rounded-lg border border-border/60 bg-muted/30 p-3 text-xs text-muted-foreground">
              <p className="flex items-center gap-1.5 font-medium text-foreground">
                <Server className="size-3.5 text-primary" />
                Active MovieStream Scrp HD Proxy Routes
              </p>
              <ul className="mt-1.5 space-y-1 font-mono text-[11px]">
                <li>GET|POST /api/scrphd/config</li>
                <li>GET /api/scrphd/catalog?provider=netmirror&amp;q=...&amp;page=1</li>
                <li>GET /api/scrphd/details?provider=...&amp;id=...&amp;url=...</li>
                <li>GET|POST /api/scrphd/play?provider=castel&amp;type=movie|tv&amp;tmdbId=...</li>
              </ul>
            </div>

            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-muted-foreground">
                {cfg?.updatedAt ? `Updated ${new Date(cfg.updatedAt).toLocaleString()}` : "Not saved yet"}
              </span>
              <Button onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending}>
                <Save className="size-4" />
                {saveMutation.isPending ? "Saving…" : "Save Configuration"}
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Live Upstream Endpoint Tester */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FlaskConical className="size-4 text-primary" />
              Live Upstream Connection Tester
            </CardTitle>
            <CardDescription>
              Verify upstream reachability, API key authentication, response latency, and normalized
              payload parsing for Castel (TMDB) or any catalog provider.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Target Provider</Label>
                <Select value={testProvider} onValueChange={setTestProvider}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="castel">Castel (TMDB Direct Stream)</SelectItem>
                    {providers.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.label} ({p.id})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {testProvider === "castel" ? (
                <div className="space-y-1.5">
                  <Label>Content Type</Label>
                  <Select
                    value={testType}
                    onValueChange={(v) => setTestType(v as "movie" | "tv")}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="movie">Movie</SelectItem>
                      <SelectItem value="tv">TV Show (S1E1)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor="scrphd-test-query">Search Query (optional)</Label>
                  <Input
                    id="scrphd-test-query"
                    value={testQuery}
                    onChange={(e) => setTestQuery(e.target.value)}
                    placeholder="Leave blank to test homepage feed"
                  />
                </div>
              )}
            </div>

            {testProvider === "castel" && (
              <div className="space-y-1.5">
                <Label htmlFor="scrphd-test-tmdb">TMDB ID</Label>
                <div className="flex flex-wrap gap-2">
                  <Input
                    id="scrphd-test-tmdb"
                    value={testTmdbId}
                    onChange={(e) => setTestTmdbId(e.target.value)}
                    placeholder="e.g. 550 (Fight Club) or 1399 (Game of Thrones)"
                    className="max-w-xs"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setTestType("movie");
                      setTestTmdbId("550");
                    }}
                  >
                    Fight Club (550)
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setTestType("tv");
                      setTestTmdbId("1399");
                    }}
                  >
                    Game of Thrones (1399)
                  </Button>
                </div>
              </div>
            )}

            <Button onClick={() => testMutation.mutate()} disabled={testMutation.isPending}>
              <FlaskConical className="size-4" />
              {testMutation.isPending ? "Testing…" : "Run Upstream Test"}
            </Button>

            {testResult && (
              <div className="space-y-2 rounded-lg border border-border/70 bg-muted/40 p-3.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-medium">
                    {testResult.ok ? (
                      <>
                        <CheckCircle2 className="size-4 text-emerald-500" />
                        <span className="text-emerald-400">
                          HTTP {testResult.status} · Healthy
                        </span>
                      </>
                    ) : (
                      <>
                        <XCircle className="size-4 text-destructive" />
                        <span className="text-destructive">
                          HTTP {testResult.status || "ERR"} · Failed
                        </span>
                      </>
                    )}
                  </div>
                  <Badge variant="secondary">{testResult.latencyMs}ms</Badge>
                </div>

                <p className="font-mono text-[11px] text-muted-foreground">
                  GET {testResult.endpoint}
                </p>

                {testResult.ok ? (
                  <div className="space-y-1 text-foreground">
                    <p>
                      Parsed items / streams: <strong>{testResult.itemCount}</strong>
                    </p>
                    {testResult.sampleTitle && (
                      <p className="truncate text-muted-foreground">
                        Sample: <span className="text-foreground">{testResult.sampleTitle}</span>
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="text-destructive">{testResult.error}</p>
                )}
              </div>
            )}

            {/* Allowlisted providers inventory */}
            <div className="space-y-2 pt-2">
              <p className="text-xs font-medium text-foreground">
                Allowlisted Scrp HD Catalog Sources
              </p>
              <div className="flex flex-wrap gap-1.5">
                {providers.map((p) => (
                  <Badge key={p.id} variant="outline" className="text-[11px] font-normal">
                    {p.label}
                  </Badge>
                ))}
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
