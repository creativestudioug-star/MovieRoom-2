// Server-only mapper bridging MovieStream's Non-Translated & Nigerian catalogs
// into the unified Mobile/TV API response format (`MovieDto`, `SeriesDto`, `CatalogResponse`, `StreamResponse`).
import {
  browseAxis,
  getAxisCaptions,
  getAxisDetails,
  getAxisFilters,
  getAxisHome,
  getAxisSeasons,
  getAxisStream,
  getAxisTrending,
  pickPlayableQualities,
  pickRecommendedAxisQuality,
  searchAxis,
  type AxisCaptionTrack,
  type AxisQuality,
  type AxisSubject,
  type AxisTitleDetails,
} from "./yocinema-axis.server";
import { resolveCachedCloudflareImageUrl } from "./cloudflare-images.server";
import { resolveMobileAssetUrl } from "./mobile-auth.server";
import { slugifyCatalogLabel, type Movie } from "./catalog";

const AXIS_MOVIE_PREFIX = "axis_m_";
const AXIS_SERIES_PREFIX = "axis_s_";
const AXIS_EPISODE_PREFIX = "axis_e_";

function encodeDetailPathToken(detailPath: string): string {
  // Base64url encoding strictly uses [A-Za-z0-9_-], matching StrictSlugOrIdSchema.
  return Buffer.from(detailPath.trim(), "utf8").toString("base64url");
}

function decodeDetailPathToken(token: string): string | null {
  try {
    const decoded = Buffer.from(token.trim(), "base64url").toString("utf8").trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function isAxisMobileMovieId(idOrSlug: string): boolean {
  return idOrSlug.startsWith(AXIS_MOVIE_PREFIX);
}

export function isAxisMobileSeriesId(idOrSlug: string): boolean {
  return idOrSlug.startsWith(AXIS_SERIES_PREFIX);
}

export function isAxisMobileEpisodeId(id: string): boolean {
  return id.startsWith(AXIS_EPISODE_PREFIX);
}

export function toAxisMobileMovieSlug(detailPath: string): string {
  return `${AXIS_MOVIE_PREFIX}${encodeDetailPathToken(detailPath)}`;
}

export function toAxisMobileSeriesSlug(detailPath: string): string {
  return `${AXIS_SERIES_PREFIX}${encodeDetailPathToken(detailPath)}`;
}

export function toAxisMobileEpisodeId(detailPath: string, season: number, episode: number): string {
  return `${AXIS_EPISODE_PREFIX}${season}_${episode}_${encodeDetailPathToken(detailPath)}`;
}

export function parseAxisMobileMovieSlug(slugOrId: string): string | null {
  if (!slugOrId.startsWith(AXIS_MOVIE_PREFIX)) return null;
  return decodeDetailPathToken(slugOrId.slice(AXIS_MOVIE_PREFIX.length));
}

export function parseAxisMobileSeriesSlug(slugOrId: string): string | null {
  if (!slugOrId.startsWith(AXIS_SERIES_PREFIX)) return null;
  return decodeDetailPathToken(slugOrId.slice(AXIS_SERIES_PREFIX.length));
}

export function parseAxisMobileEpisodeId(
  episodeId: string,
): { detailPath: string; season: number; episode: number } | null {
  if (!episodeId.startsWith(AXIS_EPISODE_PREFIX)) return null;
  const rest = episodeId.slice(AXIS_EPISODE_PREFIX.length);
  const firstSep = rest.indexOf("_");
  if (firstSep <= 0) return null;
  const secondSep = rest.indexOf("_", firstSep + 1);
  if (secondSep <= firstSep + 1) return null;
  const season = Number.parseInt(rest.slice(0, firstSep), 10);
  const episode = Number.parseInt(rest.slice(firstSep + 1, secondSep), 10);
  const detailPath = decodeDetailPathToken(rest.slice(secondSep + 1));
  if (!detailPath || !Number.isFinite(season) || !Number.isFinite(episode)) return null;
  return {
    detailPath,
    season: Math.max(1, season),
    episode: Math.max(1, episode),
  };
}

function parseReleaseYear(releaseDate?: string | null): number {
  const m = String(releaseDate ?? "").match(/\b(19|20)\d{2}\b/);
  return m ? Number.parseInt(m[0], 10) : 0;
}

function parseDurationMinutes(duration?: number | null): number {
  const raw = Number(duration ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  // Axis returns seconds for most titles (e.g. 6420) or minutes (< 400)
  return raw > 400 ? Math.round(raw / 60) : Math.round(raw);
}

function splitGenres(raw?: string | null): Array<{ id: string; name: string; slug: string }> {
  const seen = new Set<string>();
  const out: Array<{ id: string; name: string; slug: string }> = [];
  for (const part of String(raw ?? "").split(/[,/|]/)) {
    const name = part.trim();
    if (!name) continue;
    const slug = slugifyCatalogLabel(name);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ id: `genre_${slug}`, name, slug });
  }
  return out;
}

function buildAxisDownloadFilename(
  title: string,
  type: "movie" | "tv",
  season?: number,
  episode?: number,
  resolution?: number,
): string {
  const safe =
    title
      .replace(/[^a-zA-Z0-9\s._-]/g, "")
      .trim()
      .replace(/\s+/g, "_")
      .slice(0, 72) || "MovieStream";
  const epTag = type === "tv" && season && episode ? `_S${season}E${episode}` : "";
  const resTag = resolution && resolution > 0 ? `_${resolution}P` : "";
  return `${safe}${epTag}${resTag}.mp4`;
}

function mapAxisSubjectToMobileMovie(
  item: AxisSubject,
  request: Request,
  isFeatured = false,
  isNigerian = false,
): Movie {
  const slug = toAxisMobileMovieSlug(item.detailPath);
  const genres = splitGenres(item.genre);
  const poster = resolveCachedCloudflareImageUrl(item.cover || "", request, "poster");
  const backdrop = resolveCachedCloudflareImageUrl(
    item.bannerImage || item.cover || "",
    request,
    "banner",
  );
  return {
    id: slug,
    slug,
    title: item.title,
    description: item.description || "",
    release_year: parseReleaseYear(item.releaseDate),
    duration_minutes: parseDurationMinutes(item.duration),
    age_rating: "PG-13",
    rating: Number.parseFloat(item.imdbRating || "0") || 0,
    vj_name: "",
    cast_members: [],
    director: "",
    country: item.country || "",
    poster_url: poster,
    backdrop_url: backdrop,
    stills_url: backdrop,
    trailer_url: "",
    qualities: ["HD", "SD"],
    is_featured: isFeatured,
    view_count: 0,
    published: true,
    created_at: new Date().toISOString(),
    genres,
    categories: [
      isNigerian
        ? { id: "cat_nigeria", name: "Nigerian Cinema", slug: "nigeria" }
        : { id: "cat_non_translated", name: "Original Language", slug: "non-translated" },
    ],
  };
}

function mapAxisSubjectToMobileSeries(
  item: AxisSubject,
  request: Request,
  isFeatured = false,
): Record<string, unknown> {
  const slug = toAxisMobileSeriesSlug(item.detailPath);
  const poster = resolveCachedCloudflareImageUrl(item.cover || "", request, "poster");
  const backdrop = resolveCachedCloudflareImageUrl(
    item.bannerImage || item.cover || "",
    request,
    "banner",
  );
  return {
    id: slug,
    slug,
    title: item.title,
    description: item.description || "",
    release_year: parseReleaseYear(item.releaseDate),
    age_rating: "TV-14",
    rating: Number.parseFloat(item.imdbRating || "0") || 0,
    genre: item.genre || "",
    vj_name: "",
    episode_count: 0,
    cast_members: [],
    poster_url: poster,
    backdrop_url: backdrop,
    trailer_url: "",
    is_featured: isFeatured,
    episodes: [],
  };
}

function mapAudioDubsForMobile(details: AxisTitleDetails, isTv: boolean) {
  // Guide: Offer ONLY type === 0 (audio dubs) as a language switcher.
  // Choosing a dub replaces the original detailPath for all playback & caption calls.
  return (details.dubs ?? [])
    .filter((d) => d.type === 0 && Boolean(d.detailPath))
    .map((d) => ({
      lanName: d.lanName,
      lanCode: d.lanCode,
      detailPath: d.detailPath,
      slug: isTv ? toAxisMobileSeriesSlug(d.detailPath) : toAxisMobileMovieSlug(d.detailPath),
    }));
}

function mapAxisDetailsToMobileMovie(
  details: AxisTitleDetails,
  request: Request,
): Movie & {
  dubs?: Array<{ lanName: string; lanCode: string; detailPath: string; slug: string }>;
} {
  const slug = toAxisMobileMovieSlug(details.detailPath);
  const genres = splitGenres(details.genre);
  const poster = resolveCachedCloudflareImageUrl(details.cover || "", request, "poster_lg");
  const backdrop = resolveCachedCloudflareImageUrl(
    details.trailer?.cover || details.cover || "",
    request,
    "banner",
  );
  const isNigerian = (details.country || "").trim().toLowerCase() === "nigeria";
  const dubs = mapAudioDubsForMobile(details, false);
  return {
    id: slug,
    slug,
    title: details.title,
    description: details.description || "",
    release_year: parseReleaseYear(details.releaseDate),
    duration_minutes: parseDurationMinutes(details.duration),
    age_rating: "PG-13",
    rating: Number.parseFloat(details.imdbRating || "0") || 0,
    vj_name: "",
    cast_members: details.cast
      .map((c) => c.name)
      .filter(Boolean)
      .slice(0, 12),
    director: details.cast.find((c) => /director/i.test(c.role))?.name ?? "",
    country: details.country || "",
    poster_url: poster,
    backdrop_url: backdrop,
    stills_url: backdrop,
    trailer_url: details.trailer?.url ? resolveMobileAssetUrl(details.trailer.url, request) : "",
    qualities: ["1080p", "720p", "480p"],
    is_featured: false,
    view_count: 0,
    published: true,
    created_at: new Date().toISOString(),
    genres,
    categories: [
      isNigerian
        ? { id: "cat_nigeria", name: "Nigerian Cinema", slug: "nigeria" }
        : { id: "cat_non_translated", name: "Original Language", slug: "non-translated" },
    ],
    ...(dubs.length > 0 ? { dubs } : {}),
  };
}

export async function loadAxisMobileMovieDetail(
  slugOrId: string,
  request: Request,
): Promise<Movie | null> {
  const detailPath = parseAxisMobileMovieSlug(slugOrId);
  if (!detailPath) return null;
  try {
    const details = await getAxisDetails(detailPath);
    return mapAxisDetailsToMobileMovie(details, request);
  } catch {
    return null;
  }
}

export async function loadAxisMobileSeriesDetail(
  slugOrId: string,
  request: Request,
): Promise<Record<string, unknown> | null> {
  const detailPath = parseAxisMobileSeriesSlug(slugOrId);
  if (!detailPath) return null;
  try {
    const [details, seasonsRes] = await Promise.all([
      getAxisDetails(detailPath),
      getAxisSeasons(detailPath).catch(() => ({
        seasonCount: 1,
        totalEpisodes: 1,
        globalResolutions: [],
        seasons: [{ season: 1, maxEp: 1, availableResolutions: [] }],
      })),
    ]);

    const poster = resolveCachedCloudflareImageUrl(details.cover || "", request, "poster_lg");
    const backdrop = resolveCachedCloudflareImageUrl(
      details.trailer?.cover || details.cover || "",
      request,
      "banner",
    );
    const episodeThumb = resolveCachedCloudflareImageUrl(
      details.trailer?.cover || details.cover || "",
      request,
      "thumbnail",
    );
    const episodes: Array<Record<string, unknown>> = [];
    for (const s of seasonsRes.seasons) {
      const maxEp = Math.min(Math.max(1, s.maxEp), 60);
      for (let epNum = 1; epNum <= maxEp; epNum += 1) {
        episodes.push({
          id: toAxisMobileEpisodeId(details.detailPath, s.season, epNum),
          series_id: toAxisMobileSeriesSlug(details.detailPath),
          season_number: s.season,
          episode_number: epNum,
          title: `Episode ${epNum}`,
          description: "",
          duration_minutes: 0,
          thumbnail_url: episodeThumb,
        });
      }
    }

    const dubs = mapAudioDubsForMobile(details, true);

    return {
      id: toAxisMobileSeriesSlug(details.detailPath),
      slug: toAxisMobileSeriesSlug(details.detailPath),
      title: details.title,
      description: details.description || "",
      release_year: parseReleaseYear(details.releaseDate),
      age_rating: "TV-14",
      rating: Number.parseFloat(details.imdbRating || "0") || 0,
      genre: details.genre || "",
      vj_name: "",
      episode_count: episodes.length,
      cast_members: details.cast
        .map((c) => c.name)
        .filter(Boolean)
        .slice(0, 12),
      poster_url: poster,
      backdrop_url: backdrop,
      trailer_url: details.trailer?.url ? resolveMobileAssetUrl(details.trailer.url, request) : "",
      is_featured: false,
      episodes,
      ...(dubs.length > 0 ? { dubs } : {}),
    };
  } catch {
    return null;
  }
}

export async function loadAxisMobileCatalog(params: {
  type: string;
  q: string;
  genreSlug: string;
  yearFilter: number | null;
  sort: string;
  page: number;
  limit: number;
  plans: unknown[];
  request: Request;
  feedMode?: "non-translated" | "nigeria" | "any";
}): Promise<Record<string, unknown>> {
  const { type, q, genreSlug, yearFilter, sort, page, limit, plans, request } = params;
  const feedMode = params.feedMode ?? "non-translated";
  const isNigerianFeed = feedMode === "nigeria";

  // Guide: exact Axis API sort values are PascalCase: Latest, Hottest, ForYou, Rating
  const axisSort =
    sort === "rating"
      ? "Rating"
      : sort === "popular" || sort === "hottest"
        ? "Hottest"
        : sort === "foryou"
          ? "ForYou"
          : sort === "newest" || sort === "latest"
            ? "Latest"
            : isNigerianFeed
              ? "Latest"
              : "Hottest";

  if (q) {
    const res = await searchAxis({
      q,
      limit: 40,
      feedMode: isNigerianFeed ? "nigeria" : "any",
    }).catch(() => ({ query: q, count: 0, total: 0, results: [] as AxisSubject[] }));

    const filteredByType =
      type === "movies"
        ? res.results.filter((r) => r.type !== "tv")
        : type === "series"
          ? res.results.filter((r) => r.type === "tv")
          : res.results;

    const movies = filteredByType
      .filter((r) => r.type !== "tv")
      .map((r) => mapAxisSubjectToMobileMovie(r, request, false, isNigerianFeed));
    const series = filteredByType
      .filter((r) => r.type === "tv")
      .map((r) => mapAxisSubjectToMobileSeries(r, request, false));

    return {
      movies,
      series,
      genres: [],
      categories: [],
      vjs: [],
      years: [],
      genreSections: [],
      plans: [],
      totalMovies: movies.length,
      totalSeries: series.length,
      page,
      limit,
      hasMoreMovies: false,
      hasMoreSeries: false,
    };
  }

  // Guide: Search landing page before the user types shows GET /api/trending?limit=30
  if (type === "search") {
    const trending = await getAxisTrending(30, isNigerianFeed ? "Nigeria" : null).catch(
      () => [] as AxisSubject[],
    );
    const movies = trending
      .filter((r) => r.type !== "tv")
      .map((r) => mapAxisSubjectToMobileMovie(r, request, false, isNigerianFeed));
    const series = trending
      .filter((r) => r.type === "tv")
      .map((r) => mapAxisSubjectToMobileSeries(r, request, false));

    return {
      movies,
      series,
      genres: [],
      categories: [],
      vjs: [],
      years: [],
      genreSections: [],
      plans: [],
      totalMovies: movies.length,
      totalSeries: series.length,
      page: 1,
      limit: 30,
      hasMoreMovies: false,
      hasMoreSeries: false,
    };
  }

  if (type === "movies" || type === "series") {
    const browseRes = await browseAxis({
      type: type === "series" ? "tv" : "movie",
      genre: genreSlug || undefined,
      country: isNigerianFeed ? "Nigeria" : undefined,
      year: yearFilter ? String(yearFilter) : undefined,
      sort: axisSort,
      page,
      limit: Math.min(50, limit),
      feedMode,
    }).catch(() => ({ page, count: 0, hasMore: false, results: [] as AxisSubject[] }));

    const movies =
      type === "movies"
        ? browseRes.results.map((r) =>
            mapAxisSubjectToMobileMovie(r, request, false, isNigerianFeed),
          )
        : [];
    const series =
      type === "series"
        ? browseRes.results.map((r) => mapAxisSubjectToMobileSeries(r, request, false))
        : [];

    return {
      movies,
      series,
      genres: [],
      categories: [],
      vjs: [],
      years: [],
      genreSections: [],
      plans: [],
      totalMovies: browseRes.hasMore ? page * limit + limit : (page - 1) * limit + movies.length,
      totalSeries: browseRes.hasMore ? page * limit + limit : (page - 1) * limit + series.length,
      page,
      limit,
      hasMoreMovies: type === "movies" && browseRes.hasMore,
      hasMoreSeries: type === "series" && browseRes.hasMore,
    };
  }

  // Nigerian home feed uses GET /api/browse?country=Nigeria&sort=Latest&page=1&limit=...
  if (isNigerianFeed) {
    const [filtersRes, ngMoviesRes, ngSeriesRes] = await Promise.all([
      getAxisFilters().catch(() => ({ genres: [], countries: [], years: [], sortOptions: [] })),
      browseAxis({
        type: "movie",
        country: "Nigeria",
        sort: "Latest",
        page: 1,
        limit: Math.min(50, Math.max(limit, 24)),
        feedMode: "nigeria",
      }).catch(() => ({ page: 1, count: 0, hasMore: false, results: [] as AxisSubject[] })),
      browseAxis({
        type: "tv",
        country: "Nigeria",
        sort: "Latest",
        page: 1,
        limit: 24,
        feedMode: "nigeria",
      }).catch(() => ({ page: 1, count: 0, hasMore: false, results: [] as AxisSubject[] })),
    ]);

    const movies = ngMoviesRes.results.map((r, idx) =>
      mapAxisSubjectToMobileMovie(r, request, idx < 6, true),
    );
    const series = ngSeriesRes.results.map((r, idx) =>
      mapAxisSubjectToMobileSeries(r, request, idx < 4),
    );
    const genres = filtersRes.genres
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => {
        const slug = slugifyCatalogLabel(name);
        return { id: `genre_${slug}`, name, slug, count: 0 };
      });
    const years = filtersRes.years
      .map((y) => Number.parseInt(y, 10))
      .filter((y) => Number.isFinite(y) && y >= 1900 && y <= 2100)
      .map((year) => ({ year, movieCount: 0, seriesCount: 0, totalCount: 0 }));

    return {
      movies: movies.slice(0, limit),
      series: series.slice(0, Math.min(limit, 24)),
      genres,
      categories: [
        {
          id: "cat_nigeria",
          name: "Nigerian Cinema",
          slug: "nigeria",
          description: "Latest Nigerian movies and TV series",
          count: movies.length,
        },
        {
          id: "cat_non_translated",
          name: "Original Language",
          slug: "non-translated",
          description: "Original-language international movies and series",
          count: 0,
        },
      ],
      vjs: [],
      years,
      genreSections:
        movies.length > 0
          ? [
              {
                id: "axis_sec_nigerian_latest",
                name: "Latest Nigerian Releases",
                slug: "nigerian-latest",
                count: movies.length,
                movies: movies.slice(0, 15),
              },
            ]
          : [],
      plans,
      totalMovies: Math.max(
        movies.length,
        ngMoviesRes.hasMore ? movies.length + 24 : movies.length,
      ),
      totalSeries: Math.max(
        series.length,
        ngSeriesRes.hasMore ? series.length + 24 : series.length,
      ),
      page,
      limit,
      hasMoreMovies: ngMoviesRes.hasMore || movies.length > limit,
      hasMoreSeries: ngSeriesRes.hasMore || series.length > 24,
    };
  }

  // Non-Translated Home / Facets: combine Axis home banners + sections + filters
  const [homeRes, filtersRes, browseMoviesRes, browseSeriesRes] = await Promise.all([
    getAxisHome().catch(() => ({ bannerCount: 0, banners: [], sections: [], hasSportLive: false })),
    getAxisFilters().catch(() => ({ genres: [], countries: [], years: [], sortOptions: [] })),
    browseAxis({ type: "movie", sort: "Hottest", page: 1, limit: 24, feedMode }).catch(() => ({
      page: 1,
      count: 0,
      hasMore: false,
      results: [] as AxisSubject[],
    })),
    browseAxis({ type: "tv", sort: "Hottest", page: 1, limit: 24, feedMode }).catch(() => ({
      page: 1,
      count: 0,
      hasMore: false,
      results: [] as AxisSubject[],
    })),
  ]);

  const seenMovies = new Set<string>();
  const seenSeries = new Set<string>();
  const movies: Movie[] = [];
  const series: Array<Record<string, unknown>> = [];

  const addSubject = (item: AxisSubject, featured = false) => {
    if (!item.detailPath) return;
    if (item.type === "tv") {
      if (seenSeries.has(item.detailPath)) return;
      seenSeries.add(item.detailPath);
      series.push(mapAxisSubjectToMobileSeries(item, request, featured));
    } else {
      if (seenMovies.has(item.detailPath)) return;
      seenMovies.add(item.detailPath);
      movies.push(mapAxisSubjectToMobileMovie(item, request, featured, false));
    }
  };

  for (const b of homeRes.banners) addSubject(b, true);
  for (const sec of homeRes.sections) {
    if (sec.type === "subjects" && Array.isArray(sec.items)) {
      for (const item of sec.items) addSubject(item, false);
    }
  }
  for (const m of browseMoviesRes.results) addSubject(m, false);
  for (const s of browseSeriesRes.results) addSubject(s, false);

  const genreSections = homeRes.sections
    .filter((sec) => sec.type === "subjects" && sec.items.length > 0)
    .slice(0, 8)
    .map((sec) => {
      const slug = slugifyCatalogLabel(sec.title);
      const secMovies = sec.items
        .filter((i) => i.type !== "tv")
        .slice(0, 15)
        .map((i) => mapAxisSubjectToMobileMovie(i, request, false, false));
      return {
        id: `axis_sec_${slug}`,
        name: sec.title,
        slug,
        count: secMovies.length,
        movies: secMovies,
      };
    })
    .filter((s) => s.movies.length > 0);

  const genres = filtersRes.genres
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => {
      const slug = slugifyCatalogLabel(name);
      return { id: `genre_${slug}`, name, slug, count: 0 };
    });

  const years = filtersRes.years
    .map((y) => Number.parseInt(y, 10))
    .filter((y) => Number.isFinite(y) && y >= 1900 && y <= 2100)
    .map((year) => ({ year, movieCount: 0, seriesCount: 0, totalCount: 0 }));

  return {
    movies: movies.slice(0, limit),
    series: series.slice(0, Math.min(limit, 24)),
    genres,
    categories: [
      {
        id: "cat_non_translated",
        name: "Original Language",
        slug: "non-translated",
        description: "Original-language international movies and series",
        count: movies.length,
      },
      {
        id: "cat_nigeria",
        name: "Nigerian Cinema",
        slug: "nigeria",
        description: "Latest Nigerian movies and TV series",
        count: 0,
      },
    ],
    vjs: [],
    years,
    genreSections,
    plans,
    totalMovies: Math.max(
      movies.length,
      browseMoviesRes.hasMore ? movies.length + 24 : movies.length,
    ),
    totalSeries: Math.max(
      series.length,
      browseSeriesRes.hasMore ? series.length + 24 : series.length,
    ),
    page,
    limit,
    hasMoreMovies: browseMoviesRes.hasMore || movies.length > limit,
    hasMoreSeries: browseSeriesRes.hasMore || series.length > 24,
  };
}

export type AxisMobileStreamResult = {
  ok: boolean;
  url?: string;
  fallbackUrl?: string;
  qualities?: Array<{
    resolution: number;
    label: string;
    url: string;
    downloadUrl: string | null;
    sizeMb: number | null;
    codec: string | null;
  }>;
  captions?: Array<{
    id: string;
    lan: string;
    lanName: string;
    url: string;
    isDefault: boolean;
  }>;
  subtitleUrl?: string | null;
  subtitleLabel?: string | null;
  message?: string;
};

export async function resolveAxisMobileStream(params: {
  movieId?: string | null;
  episodeId?: string | null;
  premium: boolean;
  forceRefresh?: boolean;
}): Promise<AxisMobileStreamResult> {
  let detailPath: string | null = null;
  let type: "movie" | "tv" = "movie";
  let season: number | undefined;
  let episode: number | undefined;

  if (params.episodeId && isAxisMobileEpisodeId(params.episodeId)) {
    const parsed = parseAxisMobileEpisodeId(params.episodeId);
    if (!parsed) return { ok: false, message: "Episode not found." };
    detailPath = parsed.detailPath;
    type = "tv";
    season = parsed.season;
    episode = parsed.episode;
  } else if (params.movieId && isAxisMobileMovieId(params.movieId)) {
    detailPath = parseAxisMobileMovieSlug(params.movieId);
    type = "movie";
  }

  if (!detailPath) {
    return { ok: false, message: "Title not found." };
  }

  try {
    // Guide step 1: request the stream (/api/movie or /api/tv) FIRST
    const streamRes = await getAxisStream({
      detailPath,
      type,
      season,
      episode,
      forceRefresh: params.forceRefresh,
    });
    const playable = pickPlayableQualities(streamRes);
    // Pick a fast-starting default rendition (<= 720p) so multi-GB 1080p progressive MP4s
    // don't stall startup on mobile/TV networks; full 1080p remains selectable in qualities.
    const fastStart =
      pickRecommendedAxisQuality(playable.qualities, 720) ??
      playable.best ??
      playable.qualities[0] ??
      streamRes.best_free;
    const primary = fastStart?.url;
    const lighterFallback = playable.qualities.find(
      (q) => q.url !== primary && q.resolution > 0 && q.resolution < (fastStart?.resolution || 720),
    );
    const fallback = lighterFallback?.url ?? playable.qualities.find((q) => q.url !== primary)?.url;
    if (!primary) {
      return {
        ok: false,
        message:
          "This Originals title has no video link from our upstream provider right now. Please try again shortly or switch to Translated Movies.",
      };
    }

    // Guide step 2: fetch captions AFTER stream returns — strictly non-blocking.
    // Race against a 350ms budget so cached/fast captions attach immediately while slow upstream
    // caption lookups finish in the background without delaying video startup.
    const captionsPromise = getAxisCaptions({
      detailPath,
      ...(type === "tv" ? { season, episode } : {}),
    }).catch(() => ({ captions: [] as AxisCaptionTrack[] }));
    const captionsRes = await Promise.race([
      captionsPromise,
      new Promise<{ captions: AxisCaptionTrack[] }>((resolve) =>
        setTimeout(() => resolve({ captions: [] }), 350),
      ),
    ]);

    const mappedCaptions = (captionsRes.captions ?? []).map((c) => ({
      id: c.id,
      lan: c.lan,
      lanName: c.lanName,
      url: c.url,
      isDefault: c.isDefault,
    }));
    const defaultCap = mappedCaptions.find((c) => c.isDefault) ?? null;

    const mappedQualities = playable.qualities.map((q: AxisQuality) => ({
      resolution: q.resolution,
      label: q.resolution > 0 ? `${q.resolution}p` : "HD",
      url: q.url,
      downloadUrl: q.downloadUrl ?? q.url,
      sizeMb: q.size_mb ?? null,
      codec: q.codec ?? null,
    }));

    return {
      ok: true,
      url: primary,
      fallbackUrl: fallback,
      qualities: mappedQualities,
      captions: mappedCaptions,
      subtitleUrl: defaultCap?.url ?? null,
      subtitleLabel: defaultCap?.lanName ?? null,
    };
  } catch {
    return {
      ok: false,
      message: "Stream is temporarily unavailable. Please try again in a moment.",
    };
  }
}

export async function resolveAxisMobileDownload(params: {
  movieId?: string | null;
  episodeId?: string | null;
  forceRefresh?: boolean;
}): Promise<{
  ok: boolean;
  url?: string;
  filename?: string;
  sizeBytes?: number | null;
  message?: string;
}> {
  let detailPath: string | null = null;
  let type: "movie" | "tv" = "movie";
  let season: number | undefined;
  let episode: number | undefined;

  if (params.episodeId && isAxisMobileEpisodeId(params.episodeId)) {
    const parsed = parseAxisMobileEpisodeId(params.episodeId);
    if (!parsed) return { ok: false, message: "Episode not found." };
    detailPath = parsed.detailPath;
    type = "tv";
    season = parsed.season;
    episode = parsed.episode;
  } else if (params.movieId && isAxisMobileMovieId(params.movieId)) {
    detailPath = parseAxisMobileMovieSlug(params.movieId);
    type = "movie";
  }

  if (!detailPath) {
    return { ok: false, message: "Title not found." };
  }

  try {
    const streamRes = await getAxisStream({
      detailPath,
      type,
      season,
      episode,
      forceRefresh: params.forceRefresh,
    });
    const playable = pickPlayableQualities(streamRes);
    const allPlayable = playable.qualities.length > 0 ? playable.qualities : playable.best ? [playable.best] : streamRes.best_free ? [streamRes.best_free] : [];
    const mp4Candidates = allPlayable.filter((q) => {
      const candidate = (q.downloadUrl || q.url || "").trim();
      return Boolean(candidate) && !/\.m3u8(?:$|\?)/i.test(candidate);
    });
    const chosen = mp4Candidates[0];
    const downloadUrl = chosen?.downloadUrl || chosen?.url;
    if (!downloadUrl) {
      return { ok: false, message: "No direct MP4 download is available for this title." };
    }
    const sizeBytes =
      chosen?.size_mb != null && Number.isFinite(chosen.size_mb) && chosen.size_mb > 0
        ? Math.round(chosen.size_mb * 1024 * 1024)
        : null;
    const filename = buildAxisDownloadFilename(
      streamRes.title || detailPath,
      type,
      season,
      episode,
      chosen?.resolution,
    );
    return {
      ok: true,
      url: downloadUrl,
      filename,
      sizeBytes,
    };
  } catch {
    return {
      ok: false,
      message: "Download is temporarily unavailable. Please try again shortly.",
    };
  }
}
