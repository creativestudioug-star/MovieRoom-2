import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  Captions,
  Film,
  Globe,
  Languages,
  Loader2,
  Play,
  RefreshCw,
  Star,
  Tv,
  User,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { BackButton } from "@/components/ms/BackButton";
import {
  AxisSubjectRail,
  extractAxisYear,
  formatAxisDuration,
} from "@/components/ms/AxisCatalog";
import { Poster3DShowcase } from "@/components/ms/PosterCardFrame";
import { fetchAxisTitleDetailsFn } from "@/lib/yocinema-axis.functions";
import { preconnectKnownAxisCdn, warmAxisStream } from "@/lib/stream-warm";
import { AXIS_NON_TRANSLATED_ENABLED, HIDE_ALL_PUBLIC_CATALOG } from "@/lib/catalog";
import { AdminUnpublishMovieButton } from "@/components/ms/admin/AdminUnpublishMovieButton";
import { AxisDownloadButton } from "@/components/ms/Premium";
import { cn } from "@/lib/utils";

type TitleDetailSearch = {
  season?: number | undefined;
};

export const Route = createFileRoute("/title/$detailPath")({
  validateSearch: (s: Record<string, unknown>): TitleDetailSearch => {
    const sn = Number(s["season"]);
    return {
      season: Number.isFinite(sn) && sn >= 1 ? Math.floor(sn) : undefined,
    };
  },
  beforeLoad: () => {
    if (HIDE_ALL_PUBLIC_CATALOG || !AXIS_NON_TRANSLATED_ENABLED) {
      throw redirect({ to: "/movies" });
    }
  },
  head: () => ({
    meta: [{ title: "Watch on MovieStream" }],
  }),
  component: AxisTitleDetailPage,
});

function AxisTitleDetailPage() {
  const { detailPath } = Route.useParams();
  const routeSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const fetchDetails = useServerFn(fetchAxisTitleDetailsFn);

  const [selectedDubPath, setSelectedDubPath] = useState<string | null>(null);
  const [selectedSeason, setSelectedSeason] = useState<number>(routeSearch.season ?? 1);
  const [trailerOpen, setTrailerOpen] = useState(false);

  useEffect(() => {
    if (routeSearch.season != null) {
      setSelectedSeason(routeSearch.season);
    }
  }, [routeSearch.season]);

  const detailsQuery = useQuery({
    queryKey: ["axis-details", detailPath],
    staleTime: 1000 * 60 * 30,
    refetchOnWindowFocus: false,
    queryFn: () => fetchDetails({ data: { detailPath } }),
  });

  // Pre-warm the Axis stream URL & CDN TLS handshake while user views title details
  // (read-only server cache warmup; never exposes playable URLs or starts free-preview timer).
  const loadedDetails = detailsQuery.data?.ok ? detailsQuery.data.details : null;
  const loadedSeasons = detailsQuery.data?.ok ? detailsQuery.data.seasons : null;
  const loadedPlayPath = selectedDubPath || loadedDetails?.detailPath || null;
  const loadedIsTv = loadedDetails?.type === "tv";
  const loadedSeasonNum =
    loadedSeasons?.seasons.find((s) => s.season === selectedSeason)?.season ??
    loadedSeasons?.seasons[0]?.season ??
    1;

  useEffect(() => {
    preconnectKnownAxisCdn();
  }, []);

  useEffect(() => {
    if (!loadedPlayPath || !loadedDetails?.hasResource) return;
    warmAxisStream({
      detailPath: loadedPlayPath,
      type: loadedIsTv ? "tv" : "movie",
      ...(loadedIsTv ? { season: loadedSeasonNum, episode: 1 } : {}),
    });
  }, [loadedPlayPath, loadedDetails?.hasResource, loadedIsTv, loadedSeasonNum]);

  if (detailsQuery.isLoading) {
    return (
      <div className="flex min-h-[70vh] flex-col items-center justify-center gap-3 pt-20">
        <Loader2 className="size-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Loading title details…</p>
      </div>
    );
  }

  const res = detailsQuery.data;
  if (!res || !res.ok) {
    return (
      <div className="mx-auto flex min-h-[65vh] max-w-md flex-col items-center justify-center gap-4 px-6 pt-24 text-center">
        <h1 className="font-display text-3xl text-foreground">Title unavailable</h1>
        <p className="text-sm text-muted-foreground">
          {res && !res.ok ? res.error : "This title could not be loaded right now."}
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <Button variant="hero" onClick={() => void detailsQuery.refetch()}>
            <RefreshCw className="mr-1.5 size-4" /> Retry
          </Button>
          <Button asChild variant="glass">
            <Link to="/originals">Back to Originals</Link>
          </Button>
        </div>
      </div>
    );
  }

  const { details, seasons, moreLikeThis } = res;
  const isTv = details.type === "tv";
  const isNigeria = details.country.trim().toLowerCase() === "nigeria";
  const year = extractAxisYear(details.releaseDate);
  const ratingNum = Number(details.imdbRating);
  const genres = details.genre
    .split(",")
    .map((g) => g.trim())
    .filter(Boolean);

  // Per official app: offer ONLY dubs with type === 0 (audio dubs) as language switcher
  const audioDubs = details.dubs.filter((d) => d.type === 0 && d.detailPath);
  const activePlayPath = selectedDubPath || details.detailPath;
  const activeDubObj = audioDubs.find((d) => d.detailPath === selectedDubPath) ?? null;

  const seasonList = seasons?.seasons ?? [];
  const activeSeasonInfo =
    seasonList.find((s) => s.season === selectedSeason) ?? seasonList[0] ?? null;
  const activeSeasonNum = activeSeasonInfo?.season ?? 1;
  const episodeNumbers = activeSeasonInfo
    ? Array.from({ length: activeSeasonInfo.maxEp }, (_, idx) => idx + 1)
    : [];

  return (
    <div className="pb-16">
      <section className="relative min-h-[68vh] overflow-hidden md:min-h-[76vh]">
        {details.cover && (
          <img
            src={details.cover}
            alt=""
            referrerPolicy="no-referrer"
            className="pointer-events-none absolute inset-0 size-full scale-105 object-cover opacity-40 blur-[3px]"
          />
        )}
        <div className="pointer-events-none absolute inset-0 bg-hero-x" />
        <div className="pointer-events-none absolute inset-0 bg-hero-y" />

        <div className="relative mx-auto max-w-[1600px] px-4 pb-10 pt-20 md:px-8 md:pb-12 md:pt-24">
          <div className="mb-4">
            <BackButton fallbackTo={isNigeria ? "/nollywood" : "/originals"} />
          </div>

          <div className="grid gap-6 sm:gap-8 md:grid-cols-[270px_1fr] lg:grid-cols-[300px_1fr]">
            <Poster3DShowcase
              className="mx-auto w-44 sm:w-56 md:w-full"
              cardClassName={cn(
                "aspect-[2/3] w-full shadow-card outline-none ring-primary focus-visible:ring-2",
                details.hasResource && "cursor-pointer",
              )}
              renderCard={
                details.hasResource
                  ? ({ className: cardClassName, tiltHandlers, children }) => (
                      <Link
                        to="/watch/title/$detailPath"
                        params={{ detailPath: activePlayPath }}
                        search={{
                          type: isTv ? "tv" : "movie",
                          ...(isTv
                            ? {
                                season: activeSeasonNum,
                                episode: 1,
                                maxEp: activeSeasonInfo?.maxEp,
                              }
                            : {}),
                          back: details.detailPath,
                          title: details.title,
                        }}
                        aria-label={`Play ${details.title}`}
                        draggable={false}
                        {...tiltHandlers}
                        className={cardClassName}
                      >
                        {children}
                        <span
                          aria-hidden
                          className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/25 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100"
                        >
                          <span className="flex size-14 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-lg shadow-black/50 transition-transform duration-200 group-hover:scale-105">
                            <Play className="ml-0.5 size-6 fill-current" />
                          </span>
                        </span>
                      </Link>
                    )
                  : undefined
              }
            >
              {details.cover ? (
                <img
                  src={details.cover}
                  alt={details.title}
                  draggable={false}
                  referrerPolicy="no-referrer"
                  className="ms-poster-media pointer-events-none size-full select-none object-cover"
                />
              ) : (
                <div className="pointer-events-none flex size-full items-center justify-center text-muted-foreground">
                  {isTv ? <Tv className="size-12 opacity-40" /> : <Film className="size-12 opacity-40" />}
                </div>
              )}
            </Poster3DShowcase>

            <div className="min-w-0 space-y-4 sm:space-y-5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-primary/20 px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-primary">
                  {isNigeria ? "Nollywood" : isTv ? "Original Series" : "Original Movie"}
                </span>
                {activeDubObj && (
                  <span className="rounded bg-surface px-2.5 py-0.5 text-xs font-medium text-foreground">
                    Audio: {activeDubObj.lanName}
                  </span>
                )}
              </div>

              <h1 className="break-words font-display text-4xl leading-none tracking-wide text-foreground sm:text-5xl md:text-6xl">
                {details.title}
              </h1>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground sm:text-sm">
                {Number.isFinite(ratingNum) && ratingNum > 0 && (
                  <span className="inline-flex items-center gap-1 font-semibold text-foreground">
                    <Star className="size-4 fill-gold text-gold" />
                    {ratingNum.toFixed(1)}
                  </span>
                )}
                {year && <span>{year}</span>}
                {(details.durationText || details.duration > 0) && (
                  <span>{details.durationText || formatAxisDuration(details.duration)}</span>
                )}
                {details.country && (
                  <span className="inline-flex items-center gap-1">
                    <Globe className="size-3.5" /> {details.country}
                  </span>
                )}
                {seasons && seasons.seasonCount > 0 && (
                  <span>
                    {seasons.seasonCount} {seasons.seasonCount === 1 ? "Season" : "Seasons"} ·{" "}
                    {seasons.totalEpisodes} Episodes
                  </span>
                )}
              </div>

              {genres.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {genres.map((g) => (
                    <Link
                      key={g}
                      to={isNigeria ? "/nollywood" : "/originals"}
                      search={isNigeria ? { genre: g } : { view: "browse", genre: g }}
                      className="rounded-md border border-border bg-surface/80 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                    >
                      {g}
                    </Link>
                  ))}
                </div>
              )}

              {details.description && (
                <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground sm:text-base">
                  {details.description}
                </p>
              )}

              {details.subtitles && (
                <p className="flex items-start gap-2 text-xs text-muted-foreground">
                  <Captions className="mt-0.5 size-4 shrink-0 text-primary" />
                  <span>
                    <strong className="text-foreground">Subtitles:</strong> {details.subtitles}
                  </span>
                </p>
              )}

              {/* Audio Dubs Picker (dub.type === 0 only) */}
              {audioDubs.length > 0 && (
                <div className="space-y-2 pt-1">
                  <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <Languages className="size-3.5 text-primary" /> Audio Language
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedDubPath(null)}
                      className={cn(
                        "rounded-md border px-3 py-1.5 text-xs font-medium transition-colors",
                        selectedDubPath === null
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border bg-surface text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Original
                    </button>
                    {audioDubs.map((dub) => (
                      <button
                        key={dub.detailPath}
                        type="button"
                        onClick={() => setSelectedDubPath(dub.detailPath)}
                        className={cn(
                          "rounded-md border px-3 py-1.5 text-xs font-medium transition-colors",
                          selectedDubPath === dub.detailPath
                            ? "border-primary bg-primary/15 text-foreground"
                            : "border-border bg-surface text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {dub.lanName}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Action buttons */}
              <div className="flex flex-wrap items-center gap-3 pt-2">
                {details.hasResource ? (
                  <Button asChild variant="hero" size="lg">
                    <Link
                      to="/watch/title/$detailPath"
                      params={{ detailPath: activePlayPath }}
                      search={{
                        type: isTv ? "tv" : "movie",
                        ...(isTv
                          ? {
                              season: activeSeasonNum,
                              episode: 1,
                              maxEp: activeSeasonInfo?.maxEp,
                            }
                          : {}),
                        back: details.detailPath,
                        title: details.title,
                      }}
                    >
                      <Play className="size-4 fill-current" />
                      {isTv ? `Watch S${activeSeasonNum} E1` : "Watch Now"}
                    </Link>
                  </Button>
                ) : (
                  <Button variant="secondary" size="lg" disabled>
                    Not Yet Available to Stream
                  </Button>
                )}

                {details.trailer?.url && (
                  <Button variant="glass" size="lg" onClick={() => setTrailerOpen(true)}>
                    <Film className="size-4" /> Watch Trailer
                  </Button>
                )}

                <AdminUnpublishMovieButton
                  title={details.title}
                  detailPath={details.detailPath}
                  posterUrl={details.cover}
                  vjName={details.country}
                  releaseYear={year ? Number(year) : null}
                  redirectTo={isNigeria ? "/nollywood" : "/originals"}
                  size="lg"
                />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Seasons & Episodes Section for TV */}
      {isTv && seasonList.length > 0 && (
        <section className="mx-auto mt-8 max-w-[1600px] px-4 md:px-8">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-2xl tracking-wide text-foreground">
              Seasons &amp; Episodes
            </h2>
            {activeSeasonInfo?.availableResolutions.length ? (
              <span className="text-xs text-muted-foreground">
                Available up to {Math.max(...activeSeasonInfo.availableResolutions)}p HD
              </span>
            ) : null}
          </div>

          <div className="mb-4 flex flex-wrap gap-2">
            {seasonList.map((s) => (
              <button
                key={s.season}
                type="button"
                onClick={() => {
                  setSelectedSeason(s.season);
                  void navigate({ search: { season: s.season }, replace: true });
                }}
                className={cn(
                  "rounded-lg border px-4 py-2 text-sm font-semibold transition-colors",
                  s.season === activeSeasonNum
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-surface text-muted-foreground hover:border-primary/50 hover:text-foreground",
                )}
              >
                Season {s.season}
                <span className="ml-1.5 text-xs opacity-75">({s.maxEp})</span>
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {episodeNumbers.map((ep) => (
              <div
                key={ep}
                className="group flex items-center gap-1.5 rounded-lg border border-border/80 bg-surface/80 pl-3 pr-2 py-2 transition-colors hover:border-primary/70 hover:bg-primary/5"
              >
                <Link
                  to="/watch/title/$detailPath"
                  params={{ detailPath: activePlayPath }}
                  search={{
                    type: "tv",
                    season: activeSeasonNum,
                    episode: ep,
                    maxEp: activeSeasonInfo?.maxEp,
                    back: details.detailPath,
                    title: details.title,
                  }}
                  className="flex min-w-0 flex-1 items-center justify-between gap-2 py-1 text-sm font-medium text-foreground transition-colors group-hover:text-primary"
                >
                  <span className="truncate">Episode {ep}</span>
                  <Play className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:fill-primary group-hover:text-primary" />
                </Link>
                {details.hasResource && (
                  <AxisDownloadButton
                    detailPath={activePlayPath}
                    type="tv"
                    title={details.title}
                    season={activeSeasonNum}
                    episode={ep}
                    compact
                  />
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Cast & Crew */}
      {details.cast.length > 0 && (
        <section className="mx-auto mt-10 max-w-[1600px] px-4 md:px-8">
          <h2 className="mb-4 font-display text-2xl tracking-wide text-foreground">
            Cast &amp; Crew
          </h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6">
            {details.cast.slice(0, 12).map((person, i) => (
              <div
                key={`${person.name}-${i}`}
                className="flex items-center gap-3 rounded-lg border border-border/70 bg-surface/70 p-2.5"
              >
                {person.avatarUrl ? (
                  <img
                    src={person.avatarUrl}
                    alt={person.name}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    className="size-11 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <User className="size-5" />
                  </div>
                )}
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-foreground sm:text-sm">
                    {person.name}
                  </p>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {person.character || person.role}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* More Like This */}
      {moreLikeThis.length > 0 && (
        <div className="mt-12">
          <AxisSubjectRail title="More Like This" items={moreLikeThis} />
        </div>
      )}

      {/* Trailer Dialog */}
      {details.trailer?.url && (
        <Dialog open={trailerOpen} onOpenChange={setTrailerOpen}>
          <DialogContent className="max-w-3xl p-4 sm:p-6">
            <DialogHeader>
              <DialogTitle>{details.title} — Trailer</DialogTitle>
            </DialogHeader>
            <div className="aspect-video w-full overflow-hidden rounded-lg bg-black">
              <video
                src={details.trailer.url}
                poster={details.trailer.cover || details.cover}
                controls
                autoPlay
                playsInline
                className="size-full object-contain"
              />
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
