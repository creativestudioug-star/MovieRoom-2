import { useEffect, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Film,
  Layers,
  Play,
  RefreshCw,
  Search,
  Server,
  Settings,
  Tv,
  X,
} from "lucide-react";
import { PageHeader } from "@/components/ms/PageHeader";
import { POSTER_GRID_CLASS, UnifiedPosterCard } from "@/components/ms/PosterCardFrame";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/hooks/use-auth";
import {
  getScrpHdCatalogFn,
  getScrpHdDetailsFn,
  getScrpHdPublicConfigFn,
  type ScrpHdCatalogProviderId,
  type ScrpHdNormalizedItem,
  type ScrpHdNormalizedSource,
} from "@/lib/scrphd.functions";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/scrphd")({
  head: () => ({
    meta: [
      { title: "Scrp HD Movies & TV — MovieStream" },
      {
        name: "description",
        content:
          "Browse multi-source HD movies and TV series on Scrp HD with instant search and streaming on MovieStream.",
      },
      { property: "og:title", content: "Scrp HD Movies & TV — MovieStream" },
      {
        property: "og:description",
        content: "Stream multi-source HD movies and TV series via Scrp HD on MovieStream.",
      },
    ],
  }),
  component: ScrpHdBrowsePage,
});

function ScrpHdBrowsePage() {
  const { isAdmin } = useAuth();
  const navigate = useNavigate();
  const fetchConfig = useServerFn(getScrpHdPublicConfigFn);
  const fetchCatalog = useServerFn(getScrpHdCatalogFn);
  const fetchDetails = useServerFn(getScrpHdDetailsFn);

  const [provider, setProvider] = useState<ScrpHdCatalogProviderId>("netmirror");
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [selectedItem, setSelectedItem] = useState<ScrpHdNormalizedItem | null>(null);
  const [selectedSeasonLink, setSelectedSeasonLink] = useState<string>("");

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setPage(1);
    }, 350);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  const configQuery = useQuery({
    queryKey: ["scrphd-public-config"],
    queryFn: () => fetchConfig(),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const cfg = configQuery.data;
  const activeProviderMeta = cfg?.providers.find((p) => p.id === provider);

  const catalogQuery = useQuery({
    queryKey: ["scrphd-catalog", provider, debouncedQuery, page],
    enabled: cfg ? cfg.enabled && cfg.apiKeyConfigured : true,
    staleTime: 60_000,
    retry: 0,
    refetchOnWindowFocus: false,
    queryFn: () =>
      fetchCatalog({
        data: {
          provider,
          ...(debouncedQuery ? { query: debouncedQuery } : {}),
          page,
        },
      }),
  });

  const detailsQuery = useQuery({
    queryKey: [
      "scrphd-details",
      selectedItem?.provider,
      selectedItem?.providerId,
      selectedItem?.detailUrl,
      selectedSeasonLink,
    ],
    enabled: Boolean(selectedItem),
    staleTime: 120_000,
    retry: 0,
    refetchOnWindowFocus: false,
    queryFn: () =>
      fetchDetails({
        data: {
          provider: selectedItem!.provider,
          id: selectedItem!.providerId,
          ...(selectedItem!.detailUrl ? { url: selectedItem!.detailUrl } : {}),
          title: selectedItem!.title,
          ...(selectedSeasonLink ? { seasonLink: selectedSeasonLink } : {}),
        },
      }),
  });

  const openWatch = (opts: {
    sourceProvider: string;
    title: string;
    poster?: string | null;
    type?: "movie" | "tv";
    id?: string | null;
    url?: string | null;
    extractor?: string | null;
  }) => {
    void navigate({
      to: "/watch/scrphd",
      search: {
        provider: opts.sourceProvider,
        title: opts.title,
        ...(opts.poster ? { poster: opts.poster } : {}),
        ...(opts.type ? { type: opts.type } : {}),
        ...(opts.id ? { id: opts.id } : {}),
        ...(opts.url ? { url: opts.url } : {}),
        ...(opts.extractor ? { extractor: opts.extractor } : {}),
      },
    });
  };

  const handleOpenSource = (item: ScrpHdNormalizedItem, source: ScrpHdNormalizedSource) => {
    openWatch({
      sourceProvider: item.provider,
      title: `${item.title}${source.quality ? ` (${source.quality})` : ""}`,
      poster: item.posterUrl,
      type: item.contentType === "series" ? "tv" : "movie",
      ...(item.provider === "netmirror" ? { id: item.providerId } : {}),
      url: source.url,
      ...(source.extractorType ? { extractor: source.extractorType } : {}),
    });
  };

  const catalogData = catalogQuery.data;
  const items = catalogData?.success ? catalogData.items : [];
  const hasNextPage = catalogData?.success ? catalogData.hasNextPage : false;

  return (
    <div className="min-h-[85dvh] pb-16">
      <PageHeader
        title="Scrp HD"
        subtitle="Multi-source HD movies and series with on-demand stream extraction"
      >
        {isAdmin ? (
          <Button asChild variant="outline" size="sm" className="gap-1.5">
            <Link to="/admin/scrphd">
              <Settings className="size-4" />
              Manage Scrp HD
            </Link>
          </Button>
        ) : null}
      </PageHeader>

      <div className="mx-auto max-w-[1440px] space-y-6 px-4 sm:px-6 lg:px-10">
        {/* Disabled or API key missing notice */}
        {cfg && !cfg.enabled ? (
          <div className="rounded-xl border border-border/70 bg-surface/70 p-8 text-center">
            <h2 className="font-display text-2xl text-foreground">Scrp HD Is Currently Paused</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              An administrator has temporarily paused Scrp HD. Check back shortly or explore our other catalogues.
            </p>
            {isAdmin && (
              <Button asChild className="mt-4">
                <Link to="/admin/scrphd">Open Scrp HD Settings</Link>
              </Button>
            )}
          </div>
        ) : cfg && !cfg.apiKeyConfigured ? (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-6 text-center">
            <h2 className="font-display text-xl text-foreground">Scrp HD Setup Required</h2>
            <p className="mt-1.5 text-sm text-muted-foreground">
              Add your server-side <code className="rounded bg-black/30 px-1.5 py-0.5 text-xs">SCRAPERAPI_KEY</code> environment variable to activate live Scrp HD listings and playback.
            </p>
            {isAdmin && (
              <Button asChild variant="outline" className="mt-4">
                <Link to="/admin/scrphd">Configure Scrp HD</Link>
              </Button>
            )}
          </div>
        ) : (
          <>
            {/* Source switcher & search toolbar */}
            <div className="space-y-3 rounded-xl border border-border/60 bg-surface/60 p-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
                  <Server className="size-3.5 text-primary" />
                  <span>Source Index</span>
                </div>
                <div className="relative w-full sm:max-w-sm">
                  <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder={`Search ${activeProviderMeta?.label ?? "Scrp HD"}…`}
                    className="pr-9 pl-9"
                    aria-label="Search Scrp HD"
                  />
                  {searchInput && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchInput("");
                        setDebouncedQuery("");
                        setPage(1);
                      }}
                      aria-label="Clear search"
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Scrp HD sources">
                {(cfg?.providers ?? [
                  { id: "netmirror" as const, label: "NetMirror" },
                  { id: "4khdhub" as const, label: "4kHDHub" },
                  { id: "uhdmovies" as const, label: "UHDMovies" },
                  { id: "mod" as const, label: "MoviesMod" },
                  { id: "drive" as const, label: "Drive HD" },
                  { id: "movies4u" as const, label: "Movies4u" },
                  { id: "hdhub4u" as const, label: "HDHub4U" },
                  { id: "zeefliz" as const, label: "Zeefliz" },
                  { id: "vega" as const, label: "Vega Movies" },
                  { id: "zinkmovies" as const, label: "ZinkMovies" },
                  { id: "kmmovies" as const, label: "KMMovies" },
                ]).map((p) => {
                  const active = provider === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => {
                        setProvider(p.id);
                        setPage(1);
                      }}
                      className={cn(
                        "rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors",
                        active
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border/70 bg-background/60 text-muted-foreground hover:border-border hover:text-foreground",
                      )}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Catalog results or error state */}
            {catalogQuery.isLoading ? (
              <div className={POSTER_GRID_CLASS}>
                {Array.from({ length: 12 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="aspect-[2/3] animate-pulse rounded-xl border border-border/40 bg-surface/60"
                  />
                ))}
              </div>
            ) : catalogData && !catalogData.success ? (
              <div className="rounded-xl border border-border/70 bg-surface/70 p-8 text-center">
                <p className="text-sm font-medium text-foreground">{catalogData.error}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Try switching to another Scrp HD source above or retry this request.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-4 gap-1.5"
                  onClick={() => void catalogQuery.refetch()}
                >
                  <RefreshCw className="size-3.5" />
                  Retry
                </Button>
              </div>
            ) : items.length === 0 ? (
              <div className="rounded-xl border border-border/70 bg-surface/70 p-10 text-center">
                <p className="text-sm text-muted-foreground">
                  {debouncedQuery
                    ? `No results found for "${debouncedQuery}" on ${activeProviderMeta?.label ?? provider}.`
                    : `No titles returned by ${activeProviderMeta?.label ?? provider} on page ${page}.`}
                </p>
              </div>
            ) : (
              <>
                <div className={POSTER_GRID_CLASS}>
                  {items.map((item, idx) => (
                    <UnifiedPosterCard
                      key={`${item.provider}-${item.providerId}`}
                      title={item.title}
                      mediaType={item.contentType === "series" ? "tv" : "movie"}
                      posterUrl={item.posterUrl}
                      year={item.year ? Number.parseInt(item.year, 10) || null : null}
                      metaText={item.season || item.category || activeProviderMeta?.label || null}
                      topRightBadge={item.formats[0] ?? null}
                      secondaryMeta={
                        item.formats.length > 0
                          ? item.formats.slice(0, 3).join(" · ")
                          : activeProviderMeta?.label ?? "Scrp HD"
                      }
                      ctaLabel={item.contentType === "series" ? "View Episodes" : "Watch Now"}
                      priority={idx < 8}
                      onClick={() => {
                        setSelectedSeasonLink("");
                        setSelectedItem(item);
                      }}
                    />
                  ))}
                </div>

                {/* Pagination */}
                {(activeProviderMeta?.supportsPagination ?? true) && (
                  <div className="flex items-center justify-center gap-3 pt-4">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={page <= 1 || catalogQuery.isFetching}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      className="gap-1"
                    >
                      <ChevronLeft className="size-4" />
                      Previous
                    </Button>
                    <span className="text-xs font-medium text-muted-foreground">Page {page}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!hasNextPage || catalogQuery.isFetching}
                      onClick={() => setPage((p) => p + 1)}
                      className="gap-1"
                    >
                      Next
                      <ChevronRight className="size-4" />
                    </Button>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      {/* Title Details & On-Demand Source Picker Modal */}
      <Dialog
        open={Boolean(selectedItem)}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedItem(null);
            setSelectedSeasonLink("");
          }
        }}
      >
        <DialogContent className="max-h-[88dvh] max-w-2xl overflow-y-auto">
          {selectedItem && (
            <>
              <DialogHeader>
                <DialogTitle className="font-display text-2xl">{selectedItem.title}</DialogTitle>
                <DialogDescription className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="inline-flex items-center gap-1">
                    {selectedItem.contentType === "series" ? (
                      <Tv className="size-3.5" />
                    ) : (
                      <Film className="size-3.5" />
                    )}
                    {selectedItem.contentType === "series" ? "Series" : "Movie"}
                  </span>
                  {selectedItem.year && <span>· {selectedItem.year}</span>}
                  <span>· Scrp HD ({activeProviderMeta?.label ?? selectedItem.provider})</span>
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-4">
                <div className="flex flex-col gap-4 sm:flex-row">
                  {selectedItem.posterUrl && (
                    <img
                      src={selectedItem.posterUrl}
                      alt={selectedItem.title}
                      referrerPolicy="no-referrer"
                      className="h-48 w-32 shrink-0 rounded-lg border border-border/60 object-cover"
                    />
                  )}
                  <div className="min-w-0 flex-1 space-y-3">
                    {detailsQuery.data?.success && detailsQuery.data.details.description ? (
                      <p className="text-sm leading-relaxed text-muted-foreground">
                        {detailsQuery.data.details.description}
                      </p>
                    ) : null}

                    {/* Quick direct play CTA for NetMirror or single-click extraction */}
                    {selectedItem.provider === "netmirror" ? (
                      <Button
                        type="button"
                        className="gap-2"
                        onClick={() =>
                          openWatch({
                            sourceProvider: "netmirror",
                            title: selectedItem.title,
                            poster: selectedItem.posterUrl,
                            type: selectedItem.contentType === "series" ? "tv" : "movie",
                            id: selectedItem.providerId,
                          })
                        }
                      >
                        <Play className="size-4 fill-current" />
                        Play on Scrp HD
                      </Button>
                    ) : selectedItem.detailUrl ? (
                      <Button
                        type="button"
                        className="gap-2"
                        onClick={() =>
                          openWatch({
                            sourceProvider: selectedItem.provider,
                            title: selectedItem.title,
                            poster: selectedItem.posterUrl,
                            type: selectedItem.contentType === "series" ? "tv" : "movie",
                            url: selectedItem.detailUrl,
                          })
                        }
                      >
                        <Play className="size-4 fill-current" />
                        Auto-Extract &amp; Watch
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* Details loading / error */}
                {detailsQuery.isLoading ? (
                  <div className="space-y-2 pt-2">
                    <div className="h-10 animate-pulse rounded-lg bg-surface/80" />
                    <div className="h-10 animate-pulse rounded-lg bg-surface/80" />
                  </div>
                ) : detailsQuery.data && !detailsQuery.data.success ? (
                  <p className="rounded-lg border border-border/60 bg-surface/50 p-3 text-xs text-muted-foreground">
                    {detailsQuery.data.error}
                  </p>
                ) : detailsQuery.data?.success ? (
                  <div className="space-y-4">
                    {/* Seasons selector (e.g. NetMirror) */}
                    {detailsQuery.data.details.seasons.length > 0 && (
                      <div className="space-y-2">
                        <p className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                          <Layers className="size-3.5" />
                          Seasons
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {detailsQuery.data.details.seasons.map((s) => (
                            <Button
                              key={s.id}
                              type="button"
                              size="sm"
                              variant={selectedSeasonLink === s.link ? "default" : "outline"}
                              onClick={() => setSelectedSeasonLink(s.link)}
                            >
                              {s.label}
                            </Button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Episodes list */}
                    {detailsQuery.data.details.episodes.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                          Episodes ({detailsQuery.data.details.episodes.length})
                        </p>
                        <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                          {detailsQuery.data.details.episodes.map((ep) => (
                            <div
                              key={ep.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-surface/60 px-3 py-2"
                            >
                              <span className="truncate text-sm text-foreground">{ep.title}</span>
                              <Button
                                type="button"
                                size="sm"
                                className="shrink-0 gap-1.5"
                                onClick={() =>
                                  openWatch({
                                    sourceProvider: selectedItem.provider,
                                    title: `${selectedItem.title} · ${ep.title}`,
                                    poster: selectedItem.posterUrl,
                                    type: "tv",
                                    ...(selectedItem.provider === "netmirror" ? { id: ep.id } : {}),
                                    ...(ep.url ?? ep.links?.[0]?.url
                                      ? { url: ep.url ?? ep.links?.[0]?.url ?? null }
                                      : {}),
                                    ...(ep.links?.[0]?.extractorType
                                      ? { extractor: ep.links[0].extractorType }
                                      : {}),
                                  })
                                }
                              >
                                <Play className="size-3.5 fill-current" />
                                Play
                              </Button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Extracted quality / server links */}
                    {detailsQuery.data.details.sources.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                          Available Qualities &amp; Servers ({detailsQuery.data.details.sources.length})
                        </p>
                        <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
                          {detailsQuery.data.details.sources.map((src, idx) => (
                            <div
                              key={`${src.url}-${idx}`}
                              className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-surface/60 px-3 py-2"
                            >
                              <div className="min-w-0">
                                <p className="truncate text-sm font-medium text-foreground">
                                  {src.label}
                                </p>
                                <p className="truncate text-xs text-muted-foreground">
                                  {[src.quality, src.size, src.extractorType ? `Via ${src.extractorType}` : src.format.toUpperCase()]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <Button
                                  type="button"
                                  size="sm"
                                  className="gap-1.5"
                                  onClick={() => handleOpenSource(selectedItem, src)}
                                >
                                  <Play className="size-3.5 fill-current" />
                                  Watch
                                </Button>
                                {cfg?.downloadsEnabled && (
                                  <Button asChild type="button" size="sm" variant="outline">
                                    <a
                                      href={src.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      aria-label={`Open ${src.label}`}
                                    >
                                      <ExternalLink className="size-3.5" />
                                    </a>
                                  </Button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
