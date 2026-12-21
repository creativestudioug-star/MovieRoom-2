import { afterEach, describe, expect, it } from "vitest";
import {
  clearLocalTranslatedCatalogIndex,
  HIDE_ALL_PUBLIC_CATALOG,
  HIDE_MUNOWATCH_CATALOG,
  HIDE_YOCINEMA_CATALOG,
  isMunowatchCatalogRecord,
  isVisiblePublicCatalogRecord,
  isYocinemaCatalogRecord,
  normaliseMovie,
  normaliseSeriesCard,
  normalizeVjLabel,
  parseSeriesGenres,
  rememberLocalCatalogMovies,
  rememberLocalCatalogSeries,
  searchLocalTranslatedCatalog,
  seedLocalCatalogFromHomepage,
  type HomepageCatalog,
} from "@/lib/catalog";
import {
  searchLocalAxisSnapshots,
  writeAxisSnapshot,
  type AxisLocalSubjectLike,
} from "@/lib/axis-client-cache";
import { parseBrowseSearch } from "@/lib/search-params";
import { filterMovies } from "@/components/ms/MovieBrowser";

describe("Unified search & facet helpers", () => {
  afterEach(() => {
    clearLocalTranslatedCatalogIndex();
    if (typeof window !== "undefined") {
      window.localStorage?.clear();
      window.sessionStorage?.clear();
    }
  });

  it("normalizes VJ labels cleanly and filters generic Luganda placeholders", () => {
    expect(normalizeVjLabel("VJ Junior")).toBe("Junior");
    expect(normalizeVjLabel("vj. Ice P")).toBe("Ice P");
    expect(normalizeVjLabel("Emmy")).toBe("Emmy");
    expect(normalizeVjLabel("Luganda")).toBe("");
    expect(normalizeVjLabel("VJ Luganda")).toBe("");
    expect(normalizeVjLabel("")).toBe("");
  });

  it("parses multi-genre series strings into deduplicated slugs", () => {
    expect(parseSeriesGenres("Action, Drama / Sci-Fi")).toEqual([
      { name: "Action", slug: "action" },
      { name: "Drama", slug: "drama" },
      { name: "Sci-Fi", slug: "sci-fi" },
    ]);
    expect(parseSeriesGenres("Crime | crime")).toEqual([{ name: "Crime", slug: "crime" }]);
    expect(parseSeriesGenres("N/A")).toEqual([]);
  });

  it("normalizes series cards with episode counts, genres, and clean VJ names", () => {
    const card = normaliseSeriesCard({
      id: "s1",
      slug: "queen-of-the-south-mw-4131",
      title: "Queen of the South",
      genre: "Crime, Drama",
      vj_name: "VJ Junior",
      release_year: 2021,
      rating: 8.4,
      episodes: [{ id: "e1" }, { id: "e2" }, { id: "e3" }],
    });
    expect(card.vj_name).toBe("Junior");
    expect(card.episode_count).toBe(3);
    expect(card.genres).toEqual([
      { name: "Crime", slug: "crime" },
      { name: "Drama", slug: "drama" },
    ]);
  });

  it("parses browse search params including media type", () => {
    expect(parseBrowseSearch({ q: "action", type: "series", vj: "Junior", year: 2024 })).toEqual({
      q: "action",
      type: "series",
      genre: undefined,
      category: undefined,
      year: "2024",
      vj: "Junior",
      sort: undefined,
      page: undefined,
    });
    expect(parseBrowseSearch({ type: "invalid" }).type).toBeUndefined();
  });

  it("matches multi-token queries including 'VJ <name>' and genre + year combinations", () => {
    const movies = [
      normaliseMovie({
        id: "m1",
        slug: "pele",
        title: "Pele Birth of a Legend",
        release_year: 2024,
        vj_name: "VJ Junior",
        rating: 8.1,
        movie_genres: [{ genres: { id: "g1", name: "Drama", slug: "drama" } }],
        movie_categories: [{ categories: { id: "c1", name: "Trending", slug: "trending" } }],
      }),
      normaliseMovie({
        id: "m2",
        slug: "come-play",
        title: "Come Play",
        release_year: 2026,
        vj_name: "Emmy",
        rating: 7.4,
        movie_genres: [{ genres: { id: "g2", name: "Horror", slug: "horror" } }],
      }),
    ];

    expect(filterMovies(movies, { q: "VJ Junior" }).map((m) => m.id)).toEqual(["m1"]);
    expect(filterMovies(movies, { q: "drama 2024" }).map((m) => m.id)).toEqual(["m1"]);
    expect(filterMovies(movies, { q: "horror emmy" }).map((m) => m.id)).toEqual(["m2"]);
    expect(filterMovies(movies, { q: "trending" }).map((m) => m.id)).toEqual(["m1"]);
  });

  it("shows Munowatch catalog records while keeping YoCinema records hidden", () => {
    expect(HIDE_ALL_PUBLIC_CATALOG).toBe(false);
    expect(HIDE_YOCINEMA_CATALOG).toBe(true);
    expect(HIDE_MUNOWATCH_CATALOG).toBe(false);

    const yocinemaMovie = {
      id: "yo-1",
      slug: "fast-x-abc123",
      yocinema_id: "65f1234567890abcdef12345",
      munowatch_id: null,
      poster_url: "/api/yocinema/image?id=65f1234567890abcdef12345",
    };
    const yocinemaPosterOnly = {
      id: "yo-2",
      slug: "legacy-yocinema-title",
      yocinema_id: null,
      munowatch_id: null,
      poster_url: "/api/yocinema/image?id=65f1234567890abcdef99999",
    };
    const munowatchMovie = {
      id: "mw-1",
      slug: "extraction-mw-8821",
      yocinema_id: null,
      munowatch_id: "8821",
      poster_url: "https://apposters.b-cdn.net/poster.jpg",
    };
    const munowatchSlugOnly = {
      id: "mw-2",
      slug: "legacy-film-mw-9910",
      yocinema_id: "",
      munowatch_id: null,
    };

    expect(isYocinemaCatalogRecord(yocinemaMovie)).toBe(true);
    expect(isYocinemaCatalogRecord(yocinemaPosterOnly)).toBe(true);
    expect(isYocinemaCatalogRecord(munowatchMovie)).toBe(false);
    expect(isYocinemaCatalogRecord(munowatchSlugOnly)).toBe(false);

    expect(isMunowatchCatalogRecord(yocinemaMovie)).toBe(false);
    expect(isMunowatchCatalogRecord(munowatchMovie)).toBe(true);
    expect(isMunowatchCatalogRecord(munowatchSlugOnly)).toBe(true);

    expect(isVisiblePublicCatalogRecord(yocinemaMovie)).toBe(false);
    expect(isVisiblePublicCatalogRecord(yocinemaPosterOnly)).toBe(false);
    expect(isVisiblePublicCatalogRecord(munowatchMovie)).toBe(true);
    expect(isVisiblePublicCatalogRecord(munowatchSlugOnly)).toBe(true);
    expect(isVisiblePublicCatalogRecord(null)).toBe(false);
  });

  it("ranks instant local translated catalog matches by exact/prefix title and supports VJ + genre tokens", () => {
    const movies = [
      normaliseMovie({
        id: "m-sub",
        slug: "return-of-avengers-mw-10",
        title: "Return of Avengers",
        release_year: 2023,
        vj_name: "Emmy",
        rating: 9.0,
        movie_genres: [{ genres: { id: "g1", name: "Action", slug: "action" } }],
      }),
      normaliseMovie({
        id: "m-exact",
        slug: "avengers-mw-11",
        title: "Avengers",
        release_year: 2012,
        vj_name: "VJ Junior",
        rating: 8.0,
        movie_genres: [{ genres: { id: "g1", name: "Action", slug: "action" } }],
      }),
      normaliseMovie({
        id: "m-prefix",
        slug: "avengers-endgame-mw-12",
        title: "Avengers Endgame",
        release_year: 2019,
        vj_name: "VJ Junior",
        rating: 8.5,
        movie_genres: [{ genres: { id: "g2", name: "Sci-Fi", slug: "sci-fi" } }],
      }),
    ];
    const series = [
      normaliseSeriesCard({
        id: "s-1",
        slug: "avengers-assemble-mw-13",
        title: "Avengers Assemble",
        genre: "Animation, Action",
        vj_name: "Ice P",
        release_year: 2020,
        rating: 7.9,
        episodes: [{ id: "e1" }, { id: "e2" }],
      }),
    ];

    rememberLocalCatalogMovies(movies);
    rememberLocalCatalogSeries(series);

    const ranked = searchLocalTranslatedCatalog("avengers", 8);
    expect(ranked.map((r) => r.id)).toEqual(["m-exact", "m-prefix", "s-1", "m-sub"]);

    const vjGenre = searchLocalTranslatedCatalog("vj junior sci-fi", 8);
    expect(vjGenre.map((r) => r.id)).toEqual(["m-prefix"]);

    const seriesHit = searchLocalTranslatedCatalog("ice p series", 8);
    expect(seriesHit.map((r) => r.id)).toEqual(["s-1"]);

    clearLocalTranslatedCatalogIndex();
    expect(searchLocalTranslatedCatalog("avengers", 8)).toEqual([]);

    const mockHome = {
      featured: movies[1],
      featuredList: [],
      trending: [movies[2]],
      latest: [],
      most: [],
      action: [],
      comedy: [],
      romance: [],
      horror: [],
      african: [],
      recommended: [],
      categoryRows: [],
      totalCount: 2,
    } as unknown as HomepageCatalog;
    seedLocalCatalogFromHomepage(mockHome);
    expect(searchLocalTranslatedCatalog("avengers", 8).map((r) => r.id)).toEqual([
      "m-exact",
      "m-prefix",
    ]);
  });

  it("matches Axis snapshots from localStorage and sessionStorage, deduplicating by detailPath and skipping unavailable titles", () => {
    const makeSubject = (overrides: Partial<AxisLocalSubjectLike>): AxisLocalSubjectLike => ({
      title: "Sample",
      subjectId: "1",
      subjectType: 1,
      type: "movie",
      detailPath: "sample-1",
      genre: "Action",
      imdbRating: "7.5",
      country: "USA",
      description: "",
      releaseDate: "2024",
      duration: 7200,
      cover: "https://example.com/poster.jpg",
      hasResource: true,
      ...overrides,
    });

    window.sessionStorage.setItem(
      "ms_axis_home_snapshot_v1",
      JSON.stringify({
        updatedAt: Date.now(),
        data: {
          banners: [
            makeSubject({
              title: "Dune",
              detailPath: "dune-1",
              imdbRating: "8.2",
              genre: "Sci-Fi",
            }),
          ],
          sections: [
            {
              title: "Trending",
              items: [
                makeSubject({
                  title: "Dune: Part Two",
                  detailPath: "dune-2",
                  imdbRating: "8.6",
                  genre: "Sci-Fi",
                }),
                makeSubject({
                  title: "Dune Unplayable",
                  detailPath: "dune-3",
                  hasResource: false,
                }),
              ],
            },
          ],
        },
      }),
    );

    writeAxisSnapshot("search:dune", {
      ok: true,
      results: [
        makeSubject({
          title: "Dune",
          detailPath: "dune-1",
          imdbRating: "8.2",
          genre: "Sci-Fi",
        }),
        makeSubject({
          title: "Return to Dune",
          detailPath: "return-dune",
          imdbRating: "7.9",
          genre: "Adventure",
        }),
      ],
    });

    const hits = searchLocalAxisSnapshots("dune", 10);
    expect(hits.map((h) => h.detailPath)).toEqual(["dune-1", "dune-2", "return-dune"]);
  });

  it("serves SoftWatch backup catalog instantly from bundled snapshot without blocking cold-start", async () => {
    const { fetchSoftwatchBackupDashboard } = await import("@/lib/softwatch-backup.server");
    const t0 = Date.now();
    const dashboard = await fetchSoftwatchBackupDashboard(() => true);
    const elapsedMs = Date.now() - t0;

    expect(dashboard).not.toBeNull();
    const totalItems = (dashboard?.sections ?? []).reduce(
      (sum, section) => sum + (section.items?.length ?? 0),
      0,
    );
    expect(totalItems).toBeGreaterThan(50);
    expect(elapsedMs).toBeLessThan(500);
  });
});
