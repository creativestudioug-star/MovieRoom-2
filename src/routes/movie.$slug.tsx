import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";
import { Globe, Loader2, Mic, Play, Star, User } from "lucide-react";
import { getMoviePreview, movieQuery, similarMoviesQuery, type CastDetail } from "@/lib/catalog";
import { fetchCatalogMovieBySlug } from "@/lib/catalog.functions";
import { getYocinemaCastProfile, getYocinemaRelatedTitles } from "@/lib/yocinema.functions";
import { formatDuration } from "@/lib/format";
import {
  applyCdnImageFallback,
  buildPosterFallbackUrl,
  buildResponsiveImageProps,
  toCdnAssetUrl,
} from "@/lib/cdn";
import { warmMovieStream } from "@/lib/stream-warm";
import { useWatchGuard } from "@/hooks/use-watch-guard";
import { useWatchProgressForTitle } from "@/hooks/use-watch-history";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MovieRow } from "@/components/ms/MovieRow";
import { Poster3DShowcase } from "@/components/ms/PosterCardFrame";
import { Spinner } from "@/components/ms/PageHeader";
import { BackButton } from "@/components/ms/BackButton";
import { WatchlistButton } from "@/components/ms/WatchlistButton";
import { DownloadButton } from "@/components/ms/Premium";
import { AdminUnpublishMovieButton } from "@/components/ms/admin/AdminUnpublishMovieButton";
import { useCfImageResizingEnabled } from "@/components/ms/CdnConfigContext";
import { useDataSaver } from "@/lib/data-saver";

const DEFAULT_CANONICAL_ORIGIN = "https://moviestream.uk";

function toAbsoluteSeoImageUrl(rawUrl: string | null | undefined, origin: string): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/")) return `${origin.replace(/\/+$/, "")}${trimmed}`;
  return null;
}

function buildMovieSeoPayload(
  movie: {
    title: string;
    description: string;
    poster_url?: string | null;
    backdrop_url?: string | null;
    slug: string;
  },
  origin = DEFAULT_CANONICAL_ORIGIN,
) {
  const safeOrigin = origin.replace(/\/+$/, "");
  const cleanDescription = (movie.description || `${movie.title} streaming on MovieStream.`)
    .replace(/\s+/g, " ")
    .trim();
  const posterUrl = toAbsoluteSeoImageUrl(movie.poster_url || movie.backdrop_url, safeOrigin);
  let posterOrigin: string | null = null;
  if (posterUrl && /^https?:\/\//i.test(posterUrl)) {
    try {
      const originHost = new URL(posterUrl).origin;
      if (originHost !== safeOrigin) posterOrigin = originHost;
    } catch {
      posterOrigin = null;
    }
  }
  return {
    title: movie.title,
    description: cleanDescription,
    posterUrl,
    posterOrigin,
    canonicalUrl: `${safeOrigin}/movie/${encodeURIComponent(movie.slug)}`,
  };
}

function MovieNotFound() {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-4 pt-24 text-center">
      <h1 className="font-display text-3xl sm:text-4xl">Movie not found</h1>
      <p className="max-w-md text-sm text-muted-foreground">
        This movie could not be found or is no longer available.
      </p>
      <Button asChild variant="hero">
        <Link to="/movies">Browse Movies</Link>
      </Button>
    </div>
  );
}

export const Route = createFileRoute("/movie/$slug")({
  loader: async ({ context, params }) => {
    if (typeof window !== "undefined") {
      const cached =
        context.queryClient.getQueryData(movieQuery(params.slug).queryKey) ??
        getMoviePreview(params.slug);
      if (!context.queryClient.getQueryData(movieQuery(params.slug).queryKey)) {
        void context.queryClient.prefetchQuery(movieQuery(params.slug)).catch(() => null);
      }
      return cached ? buildMovieSeoPayload(cached, window.location.origin) : null;
    }
    // Server render: single deduplicated fetch via ISR-backed server function (86400s TTL, tagged movie-<id>).
    // Seed queryClient immediately so page render reuses the exact same movie without refetching.
    // Transient upstream errors propagate instead of caching or returning a false 404.
    const movie = await fetchCatalogMovieBySlug({ data: { slug: params.slug } });
    if (!movie) throw notFound();
    context.queryClient.setQueryData(movieQuery(params.slug).queryKey, movie);
    return buildMovieSeoPayload(movie, DEFAULT_CANONICAL_ORIGIN);
  },
  head: ({ loaderData }) => {
    if (!loaderData) {
      return {
        meta: [{ title: "MovieStream — Watch Movies Online" }],
      };
    }
    const pageTitle = `${loaderData.title} — Watch on MovieStream`;
    const metaDesc = loaderData.description.slice(0, 155);
    return {
      meta: [
        { title: pageTitle },
        { name: "description", content: metaDesc },
        { property: "og:title", content: pageTitle },
        { property: "og:description", content: metaDesc },
        { property: "og:type", content: "video.movie" },
        { property: "og:url", content: loaderData.canonicalUrl },
        ...(loaderData.posterUrl
          ? [
              { property: "og:image", content: loaderData.posterUrl },
              { name: "twitter:image", content: loaderData.posterUrl },
            ]
          : []),
        { name: "twitter:card", content: "summary_large_image" },
        { name: "twitter:title", content: pageTitle },
        { name: "twitter:description", content: metaDesc },
      ],
      links: [
        { rel: "canonical", href: loaderData.canonicalUrl },
        ...(loaderData.posterOrigin
          ? [{ rel: "preconnect", href: loaderData.posterOrigin, crossOrigin: "anonymous" as const }]
          : []),
      ],
    };
  },
  notFoundComponent: MovieNotFound,
  pendingComponent: Spinner,
  component: MovieDetails,
});

function MovieDetails() {
  const { slug } = Route.useParams();
  const { data: movie, isLoading } = useQuery({
    ...movieQuery(slug),
    placeholderData: () => getMoviePreview(slug),
  });
  const fetchRelated = useServerFn(getYocinemaRelatedTitles);
  const fetchCast = useServerFn(getYocinemaCastProfile);
  const [selectedCast, setSelectedCast] = useState<CastDetail | null>(null);

  const relatedIds = useQuery({
    queryKey: ["yocinema-related", movie?.yocinema_id],
    enabled: !!movie?.yocinema_id,
    staleTime: 1000 * 60 * 10,
    refetchOnWindowFocus: false,
    queryFn: () => fetchRelated({ data: { yocinemaId: movie!.yocinema_id! } }),
  });

  const genreIds = movie?.genres.map((g) => g.id) ?? [];
  const yoRelatedIds = relatedIds.data?.ids ?? [];
  const { data: similar = [] } = useQuery({
    ...similarMoviesQuery(movie?.id ?? "", genreIds, yoRelatedIds),
    enabled: !!movie,
  });

  const castProfile = useQuery({
    queryKey: ["yocinema-cast", selectedCast?.castId],
    enabled: !!selectedCast?.castId,
    staleTime: 1000 * 60 * 15,
    refetchOnWindowFocus: false,
    queryFn: () => fetchCast({ data: { castId: selectedCast!.castId! } }),
  });

  const { isAuthenticated, checkingKey, openWatch } = useWatchGuard();
  const cfEnvEnabled = useCfImageResizingEnabled();
  const { active: dataSaverActive } = useDataSaver();
  const watchStatus = useWatchProgressForTitle({
    contentId: movie?.id ?? null,
    slug: movie?.slug ?? slug,
    mediaType: "movie",
  });

  // Begin resolving and caching the streaming source in the background as soon as
  // the user opens Movie Details (returns only safe preconnect metadata, never URLs).
  useEffect(() => {
    if (!movie?.id) return;
    warmMovieStream(movie.id, movie.slug);
  }, [movie?.id, movie?.slug]);

  if (isLoading && !movie) return <Spinner />;
  if (!movie) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-4 pt-24 text-center">
        <h1 className="font-display text-3xl sm:text-4xl">Movie unavailable</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          This movie could not be found or is no longer available.
        </p>
        <Button asChild variant="hero">
          <Link to="/movies">Browse Movies</Link>
        </Button>
      </div>
    );
  }

  const directors = movie.crew?.directors ?? [];
  const writers = movie.crew?.writers ?? [];
  const producers = movie.crew?.producers ?? [];
  const castItems: CastDetail[] =
    movie.cast_details.length > 0
      ? movie.cast_details
      : movie.cast_members.map((name) => ({ name, role: "cast" }));

  const posterFallback = buildPosterFallbackUrl({
    id: movie.id,
    title: movie.title,
    vj: movie.vj_name,
    year: movie.release_year,
    kind: "movie",
  });
  const backdropImg = buildResponsiveImageProps(
    movie.backdrop_url || movie.poster_url || posterFallback,
    "hero",
    { enabled: cfEnvEnabled, dataSaver: dataSaverActive },
  );
  const posterImg = buildResponsiveImageProps(movie.poster_url || posterFallback, "poster", {
    enabled: cfEnvEnabled,
    dataSaver: dataSaverActive,
  });

  return (
    <div>
      <section className="relative min-h-[70vh] overflow-hidden md:min-h-[80vh]">
        <img
          key={`backdrop-${movie.id}`}
          src={backdropImg.src}
          srcSet={backdropImg.srcSet}
          sizes={backdropImg.sizes}
          alt=""
          loading="eager"
          decoding="async"
          width={1920}
          height={1088}
          referrerPolicy="no-referrer"
          onError={(e) => {
            if (!applyCdnImageFallback(e.currentTarget, [movie.poster_url, posterFallback])) {
              e.currentTarget.style.display = "none";
            }
          }}
          className="pointer-events-none absolute inset-0 size-full scale-105 object-cover opacity-50 blur-[2px]"
        />
        <div className="pointer-events-none absolute inset-0 bg-hero-x" />
        <div className="pointer-events-none absolute inset-0 bg-hero-y" />
        <div className="relative mx-auto max-w-[1600px] px-4 pb-10 pt-20 sm:pt-22 md:px-8 md:pb-12 md:pt-24">
          <div className="mb-3 sm:mb-4">
            <BackButton fallbackTo="/movies" />
          </div>
          <div className="grid gap-6 sm:gap-8 md:grid-cols-[280px_1fr] lg:grid-cols-[300px_1fr]">
            <Poster3DShowcase
              className="mx-auto w-44 sm:w-56 md:w-full"
              cardClassName="aspect-[2/3] w-full cursor-pointer shadow-card outline-none ring-primary focus-visible:ring-2"
              renderCard={({ className: cardClassName, tiltHandlers, children }) => (
                <button
                  type="button"
                  draggable={false}
                  aria-label={`Play ${movie.title}`}
                  disabled={checkingKey === `movie:${movie.slug}`}
                  onPointerEnter={(e) => {
                    tiltHandlers.onPointerEnter(e);
                    if (isAuthenticated) warmMovieStream(movie.id);
                  }}
                  onPointerMove={tiltHandlers.onPointerMove}
                  onPointerLeave={tiltHandlers.onPointerLeave}
                  onPointerDown={tiltHandlers.onPointerDown}
                  onPointerUp={tiltHandlers.onPointerUp}
                  onPointerCancel={tiltHandlers.onPointerCancel}
                  onFocus={() => {
                    if (isAuthenticated) warmMovieStream(movie.id);
                  }}
                  onTouchStart={() => {
                    if (isAuthenticated) warmMovieStream(movie.id);
                  }}
                  onClick={() => {
                    void openWatch({
                      kind: "movie",
                      movieId: movie.id,
                      slug: movie.slug,
                      title: movie.title,
                    });
                  }}
                  className={cardClassName}
                >
                  {children}
                  <span
                    aria-hidden
                    className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/25 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100"
                  >
                    <span className="flex size-14 items-center justify-center rounded-full bg-primary/95 text-primary-foreground shadow-lg shadow-black/50 transition-transform duration-200 group-hover:scale-105">
                      {checkingKey === `movie:${movie.slug}` ? (
                        <Loader2 className="size-6 animate-spin" />
                      ) : (
                        <Play className="ml-0.5 size-6 fill-current" />
                      )}
                    </span>
                  </span>
                </button>
              )}
            >
              <img
                key={`poster-${movie.id}`}
                src={posterImg.src}
                srcSet={posterImg.srcSet}
                sizes={posterImg.sizes}
                alt={`${movie.title} poster`}
                draggable={false}
                loading="eager"
                decoding="sync"
                fetchPriority="high"
                referrerPolicy="no-referrer"
                onError={(e) => {
                  const coverFallback = movie.yocinema_id
                    ? `/api/yocinema/image?path=${encodeURIComponent(`/api/v1/movies/${movie.yocinema_id}/cover`)}`
                    : null;
                  applyCdnImageFallback(e.currentTarget, [coverFallback, movie.backdrop_url, posterFallback]);
                }}
                className="ms-poster-media pointer-events-none size-full select-none object-cover"
                width={400}
                height={600}
              />
            </Poster3DShowcase>
          <div className="min-w-0 space-y-4 sm:space-y-5">
            <h1 className="break-words text-4xl leading-none sm:text-5xl md:text-6xl lg:text-7xl">{movie.title}</h1>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground sm:text-sm">
              <span className="flex items-center gap-1 font-semibold text-foreground">
                <Star className="size-4 fill-gold text-gold" />
                {movie.rating.toFixed(1)}
                {movie.imdb_rating_count > 0 && (
                  <span className="text-xs font-normal text-muted-foreground">({movie.imdb_rating_count.toLocaleString("en-US")})</span>
                )}
              </span>
              <span>{movie.release_year}</span>
              <span className="rounded border border-border px-1.5">{movie.age_rating}</span>
              {movie.duration_minutes > 0 && <span>{formatDuration(movie.duration_minutes)}</span>}
              {movie.country && (
                <span className="flex items-center gap-1">
                  <Globe className="size-3.5" /> {movie.country}
                </span>
              )}
              {movie.vj_name && (
                <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2.5 py-0.5 text-xs font-semibold text-primary">
                  <Mic className="size-3" /> VJ {movie.vj_name}
                </span>
              )}
              <span>{movie.qualities.includes("720p") ? "HD" : "SD"}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {movie.genres.map((g) => (
                <Link key={g.id} to="/search" search={{ genre: g.slug }} className="rounded-full bg-secondary px-3 py-1 text-xs hover:bg-accent">
                  {g.name}
                </Link>
              ))}
            </div>
            <p className="max-w-2xl text-sm leading-relaxed text-foreground/85 sm:text-base md:text-lg">{movie.description}</p>
            <dl className="grid max-w-2xl gap-2 text-sm sm:grid-cols-[100px_1fr]">
              {castItems.length > 0 && (
                <>
                  <dt className="text-muted-foreground">Starring</dt>
                  <dd>
                    {castItems.slice(0, 8).map((c, i) => (
                      <span key={`${c.name}-${i}`}>
                        {i > 0 && ", "}
                        {c.castId ? (
                          <button
                            type="button"
                            onClick={() => setSelectedCast(c)}
                            className="underline decoration-border underline-offset-4 hover:text-primary"
                          >
                            {c.name}
                          </button>
                        ) : (
                          <Link to="/search" search={{ q: c.name }} className="hover:text-primary">
                            {c.name}
                          </Link>
                        )}
                      </span>
                    ))}
                  </dd>
                </>
              )}
              {(directors.length > 0 || movie.director) && (
                <>
                  <dt className="text-muted-foreground">Director</dt>
                  <dd>{directors.length > 0 ? directors.map((d) => d.name).join(", ") : movie.director}</dd>
                </>
              )}
              {writers.length > 0 && (
                <>
                  <dt className="text-muted-foreground">Writers</dt>
                  <dd>{writers.map((w) => w.name).join(", ")}</dd>
                </>
              )}
              {producers.length > 0 && (
                <>
                  <dt className="text-muted-foreground">Producers</dt>
                  <dd>{producers.map((p) => p.name).join(", ")}</dd>
                </>
              )}
            </dl>
            {watchStatus.status !== "none" && (
              <div className="max-w-sm space-y-1.5 pt-1" data-testid="movie-detail-progress">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {watchStatus.status === "watched"
                      ? "Watched"
                      : `${watchStatus.progressPercent}% watched`}
                  </span>
                  {watchStatus.status === "in_progress" && watchStatus.remainingLabel && (
                    <span className="tabular-nums">{watchStatus.remainingLabel}</span>
                  )}
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                  <div
                    className="h-full bg-primary transition-[width] duration-300"
                    style={{
                      width: `${
                        watchStatus.status === "watched"
                          ? 100
                          : Math.max(4, watchStatus.progressPercent)
                      }%`,
                    }}
                  />
                </div>
              </div>
            )}
            <div className="flex flex-col gap-2.5 pt-2 sm:flex-row sm:flex-wrap sm:gap-3 [&>*]:w-full sm:[&>*]:w-auto">
              <Button
                type="button"
                variant="hero"
                size="xl"
                disabled={checkingKey === `movie:${movie.slug}`}
                onPointerEnter={() => {
                  if (isAuthenticated) warmMovieStream(movie.id);
                }}
                onFocus={() => {
                  if (isAuthenticated) warmMovieStream(movie.id);
                }}
                onTouchStart={() => {
                  if (isAuthenticated) warmMovieStream(movie.id);
                }}
                onClick={() => {
                  void openWatch({
                    kind: "movie",
                    movieId: movie.id,
                    slug: movie.slug,
                    title: movie.title,
                    ...(watchStatus.status === "watched" ? { startAtBeginning: true } : {}),
                  });
                }}
              >
                {checkingKey === `movie:${movie.slug}` ? (
                  <>
                    <Loader2 className="animate-spin" /> Checking…
                  </>
                ) : (
                  <>
                    <Play className="fill-current" />{" "}
                    {watchStatus.status === "watched"
                      ? "Watch again"
                      : watchStatus.status === "in_progress"
                        ? "Resume"
                        : "Watch Now"}
                  </>
                )}
              </Button>
              <WatchlistButton movieId={movie.id} movieSlug={movie.slug} />
              <DownloadButton movieId={movie.id} />
              <AdminUnpublishMovieButton
                title={movie.title}
                movieId={movie.id}
                slug={movie.slug}
                munowatchId={movie.munowatch_id ?? null}
                posterUrl={movie.poster_url}
                vjName={movie.vj_name}
                releaseYear={movie.release_year}
                redirectTo="/movies"
                size="xl"
              />
            </div>
            </div>
          </div>
        </div>
      </section>

      {castItems.some((c) => c.avatarUrl || c.castId) && (
        <section className="mx-auto max-w-[1600px] px-4 py-8 md:px-8">
          <h2 className="mb-4 text-3xl">Cast & Crew</h2>
          <div className="flex gap-4 overflow-x-auto pb-2 scrollbar-none">
            {castItems.slice(0, 14).map((c, i) => (
              <button
                key={`${c.name}-${i}`}
                type="button"
                onClick={() => (c.castId ? setSelectedCast(c) : undefined)}
                className="w-28 shrink-0 text-left group"
              >
                <div className="aspect-square overflow-hidden rounded-xl bg-surface border border-border">
                  {c.avatarUrl ? (
                    <img
                      src={toCdnAssetUrl(c.avatarUrl)}
                      alt={c.name}
                      loading="lazy"
                      decoding="async"
                      width={112}
                      height={112}
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        applyCdnImageFallback(e.currentTarget);
                      }}
                      className="size-full object-cover transition-transform group-hover:scale-105"
                    />
                  ) : (
                    <div className="flex size-full items-center justify-center text-muted-foreground">
                      <User className="size-8" />
                    </div>
                  )}
                </div>
                <p className="mt-2 truncate text-xs font-semibold group-hover:text-primary">{c.name}</p>
                {c.character && <p className="truncate text-[11px] text-muted-foreground">{c.character}</p>}
              </button>
            ))}
          </div>
        </section>
      )}

      {movie.stills_url && (
        <section className="mx-auto max-w-[1600px] px-4 py-8 md:px-8">
          <h2 className="mb-4 text-3xl">Scene Stills</h2>
          <img
            src={toCdnAssetUrl(movie.stills_url)}
            alt={`${movie.title} still`}
            loading="lazy"
            decoding="async"
            width={1280}
            height={720}
            referrerPolicy="no-referrer"
            onError={(e) => {
              applyCdnImageFallback(e.currentTarget);
            }}
            className="aspect-video w-full max-w-4xl rounded-xl bg-muted object-cover shadow-card"
          />
        </section>
      )}

      {movie.trailer_url && (
        <section className="mx-auto max-w-[1600px] px-4 py-10 md:px-8">
          <h2 className="mb-4 text-3xl">Trailer</h2>
          <video src={movie.trailer_url} controls preload="none" playsInline poster={toCdnAssetUrl(movie.backdrop_url)} className="aspect-video w-full max-w-4xl rounded-xl bg-muted shadow-card" />
        </section>
      )}

      <div className="py-6">
        <MovieRow title="More Like This" movies={similar} defer />
      </div>

      <Dialog open={!!selectedCast} onOpenChange={(open) => !open && setSelectedCast(null)}>
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-display text-3xl">{selectedCast?.name}</DialogTitle>
          </DialogHeader>
          {castProfile.isLoading ? (
            <Spinner />
          ) : castProfile.data && !castProfile.data.ok ? (
            <p className="text-sm text-muted-foreground">{castProfile.data.error}</p>
          ) : castProfile.data?.ok ? (
            <div className="space-y-5">
              <div className="flex flex-col gap-4 sm:flex-row">
                {castProfile.data.profile.photo && (
                  <img
                    src={toCdnAssetUrl(castProfile.data.profile.photo)}
                    alt={castProfile.data.profile.name}
                    referrerPolicy="no-referrer"
                    onError={(e) => {
                      applyCdnImageFallback(e.currentTarget);
                    }}
                    className="mx-auto size-24 shrink-0 rounded-xl bg-surface object-cover sm:mx-0"
                  />
                )}
                <div className="space-y-1 text-sm">
                  {castProfile.data.profile.knownFor && (
                    <p className="text-primary font-semibold">{castProfile.data.profile.knownFor}</p>
                  )}
                  {castProfile.data.profile.birthday && (
                    <p className="text-muted-foreground">Born: {castProfile.data.profile.birthday}</p>
                  )}
                  {castProfile.data.profile.placeOfBirth && (
                    <p className="text-muted-foreground">{castProfile.data.profile.placeOfBirth}</p>
                  )}
                  {castProfile.data.profile.bio && (
                    <p className="pt-2 text-foreground/85 leading-relaxed">{castProfile.data.profile.bio}</p>
                  )}
                </div>
              </div>
              {castProfile.data.profile.filmography && castProfile.data.profile.filmography.length > 0 && (
                <div>
                  <h3 className="mb-3 font-display text-xl">Filmography</h3>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {castProfile.data.profile.filmography.map((f, idx) => (
                      <div
                        key={f.versions?.[0]?.movieId || `${f.title}-${f.releaseDate ?? idx}`}
                        className="flex gap-3 rounded-lg border border-border bg-surface p-2.5"
                      >
                        {f.poster && (
                          <img
                            src={toCdnAssetUrl(f.poster)}
                            alt={f.title}
                            referrerPolicy="no-referrer"
                            onError={(e) => {
                              applyCdnImageFallback(e.currentTarget);
                            }}
                            className="h-20 w-14 shrink-0 rounded object-cover bg-muted"
                          />
                        )}
                        <div className="min-w-0 flex-1 text-xs">
                          <p className="truncate font-semibold text-sm">{f.title}</p>
                          {f.character && <p className="truncate text-muted-foreground">as {f.character}</p>}
                          {f.releaseDate && <p className="text-muted-foreground">{f.releaseDate.slice(0, 4)}</p>}
                          {f.versions && f.versions.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              {f.versions.map((v) =>
                                v.localSlug ? (
                                  <Link
                                    key={v.movieId}
                                    to="/movie/$slug"
                                    params={{ slug: v.localSlug }}
                                    onClick={() => setSelectedCast(null)}
                                    className="rounded bg-primary/20 px-2 py-0.5 text-[11px] font-semibold text-primary hover:bg-primary/30"
                                  >
                                    Watch {v.vjName ? `(VJ ${v.vjName})` : ""}
                                  </Link>
                                ) : null,
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
