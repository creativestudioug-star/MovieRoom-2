import { describe, expect, it, beforeEach } from "vitest";
import {
  buildAxisEpisodeItemKey,
  buildEpisodeItemKey,
  buildMovieItemKey,
  buildStartFromBeginningUrl,
  computeContinueWatching,
  computeRecentlyWatched,
  computeResumePositionSeconds,
  formatEpisodeCode,
  formatRemainingTime,
  formatTimestamp,
  isCompletedProgress,
  isEligibleForHistory,
  mergeWatchHistoryItems,
  resolveTitleProgressState,
  sanitizeInternalPath,
  sanitizeMediaUrl,
  type SeriesEpisodeRef,
  type WatchHistoryItem,
} from "./watch-history";
import { buildSafeContinueWatchingList } from "./watch-history.server";
import {
  _resetBrowseHistoryForTests,
  consumePendingScrollRestore,
  getPreWatchBrowseHref,
  hasInternalPreviousLocation,
  markPendingScrollRestore,
  popPreviousBrowseLocation,
  recordBrowseLocation,
  saveScrollPosition,
} from "./nav-history";

function makeMovie(overrides: Partial<WatchHistoryItem> = {}): WatchHistoryItem {
  return {
    itemKey: buildMovieItemKey("action-hero"),
    mediaType: "movie",
    catalog: "translated",
    slug: "action-hero",
    title: "Action Hero",
    posterUrl: "/api/poster?id=1",
    thumbnailUrl: "/api/poster?id=1",
    watchUrl: "/watch/action-hero",
    detailUrl: "/movie/action-hero",
    positionSeconds: 600,
    durationSeconds: 3600,
    watchedSeconds: 600,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<WatchHistoryItem> = {}): WatchHistoryItem {
  return {
    itemKey: buildEpisodeItemKey("ep-1"),
    mediaType: "episode",
    catalog: "translated",
    contentId: "ep-1",
    episodeId: "ep-1",
    seriesKey: "series:dark-horizon",
    seriesSlug: "dark-horizon",
    seriesTitle: "Dark Horizon",
    title: "Dark Horizon",
    episodeTitle: "Pilot",
    posterUrl: "/api/poster?id=2",
    thumbnailUrl: "/api/poster?id=2",
    watchUrl: "/watch/episode/ep-1",
    detailUrl: "/series/dark-horizon",
    seasonNumber: 1,
    episodeNumber: 1,
    positionSeconds: 900,
    durationSeconds: 2700,
    watchedSeconds: 900,
    updatedAtMs: 1_700_000_000_000,
    nextEpisode: {
      watchUrl: "/watch/episode/ep-2",
      title: "The Signal",
      seasonNumber: 1,
      episodeNumber: 2,
      episodeId: "ep-2",
      thumbnailUrl: "/api/poster?id=2b",
    },
    ...overrides,
  };
}

describe("watch-history business rules", () => {
  it("rule 3: requires at least 60 seconds of active watch time and excludes paused/seeked-only time", () => {
    expect(isEligibleForHistory(0, 3600)).toBe(false);
    expect(isEligibleForHistory(59, 3600)).toBe(false);
    expect(isEligibleForHistory(60, 3600)).toBe(true);
    // Seeking past 60s with only 15s actively watched must NOT record
    expect(isEligibleForHistory(1200, 3600, { watchedSeconds: 15 })).toBe(false);
    expect(isEligibleForHistory(1200, 3600, { watchedSeconds: 60 })).toBe(true);
    // Explicitly marking watched always qualifies
    expect(isEligibleForHistory(10, 3600, { watchedSeconds: 0, finished: true })).toBe(true);

    const shortMovie = makeMovie({ positionSeconds: 50, watchedSeconds: 50, durationSeconds: 3600 });
    expect(computeContinueWatching([shortMovie])).toHaveLength(0);
    expect(computeRecentlyWatched([shortMovie])).toHaveLength(0);
  });

  it("rule 6 & 8: marks movies finished at >= 95% OR when end credits start, removes from CW, marks Watched", () => {
    expect(isCompletedProgress(94, 100)).toBe(false);
    expect(isCompletedProgress(95, 100)).toBe(true);
    expect(isCompletedProgress(3420, 3600)).toBe(true);
    // End credits reached before 95%
    expect(isCompletedProgress(3100, 3600, { creditsStartSeconds: 3000 })).toBe(true);
    expect(isCompletedProgress(2999, 3600, { creditsStartSeconds: 3000 })).toBe(false);
    // Explicit finished flag
    expect(isCompletedProgress(500, 3600, { finished: true })).toBe(true);

    const unfinished = makeMovie({
      itemKey: buildMovieItemKey("unfinished"),
      title: "Unfinished",
      positionSeconds: 1800,
      durationSeconds: 3600,
      updatedAtMs: 2_000,
    });
    const completed = makeMovie({
      itemKey: buildMovieItemKey("completed"),
      title: "Completed",
      positionSeconds: 3450,
      durationSeconds: 3600,
      updatedAtMs: 3_000,
    });
    const creditsDone = makeMovie({
      itemKey: buildMovieItemKey("credits-done"),
      title: "Credits Done",
      positionSeconds: 3050,
      durationSeconds: 3600,
      creditsStartSeconds: 3000,
      updatedAtMs: 4_000,
    });

    const cw = computeContinueWatching([unfinished, completed, creditsDone]);
    expect(cw.map((i) => i.title)).toEqual(["Unfinished"]);
    expect(cw[0]?.progressPercent).toBe(50);
    expect(cw[0]?.remainingSeconds).toBe(1800);

    const rw = computeRecentlyWatched([unfinished, completed, creditsDone]);
    expect(rw.map((i) => i.title)).toEqual(["Credits Done", "Completed", "Unfinished"]);
    expect(rw[0]?.completed).toBe(true);
    expect(rw[1]?.completed).toBe(true);
    expect(rw[2]?.completed).toBe(false);
  });

  it("rule 7: keeps series in Continue Watching on episode finish and advances to next episode at 0:00 across seasons", () => {
    const season1Finale = makeEpisode({
      itemKey: buildAxisEpisodeItemKey("show-x", 1, 10),
      catalog: "non_translated",
      seriesKey: "axis_series:show-x",
      detailPath: "show-x",
      seasonNumber: 1,
      episodeNumber: 10,
      positionSeconds: 2300,
      durationSeconds: 2400, // 95.8%
      updatedAtMs: 9_000,
      nextEpisode: {
        watchUrl: "/watch/title/show-x?type=tv&season=2&episode=1&maxEp=8&back=show-x&title=Show+X",
        title: "New Dawn",
        seasonNumber: 2,
        episodeNumber: 1,
        thumbnailUrl: "/api/poster?id=s2e1",
      },
    });

    const cw = computeContinueWatching([season1Finale], { catalog: "non_translated" });
    expect(cw).toHaveLength(1);
    expect(cw[0]?.isNextEpisodeOffer).toBe(true);
    expect(cw[0]?.positionSeconds).toBe(0);
    expect(cw[0]?.resumePositionSeconds).toBe(0);
    expect(cw[0]?.seasonNumber).toBe(2);
    expect(cw[0]?.episodeNumber).toBe(1);
    expect(cw[0]?.watchUrl).toContain("season=2&episode=1");
  });

  it("rule 8: removes a TV series from Continue Watching once its final episode is finished", () => {
    const finalEp = makeEpisode({
      itemKey: buildEpisodeItemKey("ep-final"),
      seasonNumber: 3,
      episodeNumber: 8,
      positionSeconds: 2350,
      durationSeconds: 2400,
      nextEpisode: null,
      updatedAtMs: 12_000,
    });

    const cw = computeContinueWatching([finalEp]);
    expect(cw).toHaveLength(0);

    const rw = computeRecentlyWatched([finalEp]);
    expect(rw).toHaveLength(1);
    expect(rw[0]?.completed).toBe(true);

    const state = resolveTitleProgressState([finalEp], {
      seriesSlug: "dark-horizon",
      seriesKey: "series:dark-horizon",
      mediaType: "series",
    });
    expect(state.status).toBe("watched");
    expect(state.actionLabel).toBe("Watch again");
  });

  it("rule 9: revives a finished series when new episodes are added, offering the first unwatched episode", () => {
    const s1e1 = makeEpisode({
      itemKey: buildEpisodeItemKey("ep-1"),
      contentId: "ep-1",
      episodeId: "ep-1",
      seasonNumber: 1,
      episodeNumber: 1,
      positionSeconds: 2400,
      durationSeconds: 2400,
      finished: true,
      nextEpisode: null,
      updatedAtMs: 10_000,
    });
    const s1e2 = makeEpisode({
      itemKey: buildEpisodeItemKey("ep-2"),
      contentId: "ep-2",
      episodeId: "ep-2",
      seasonNumber: 1,
      episodeNumber: 2,
      positionSeconds: 2400,
      durationSeconds: 2400,
      finished: true,
      nextEpisode: null,
      updatedAtMs: 20_000,
    });

    // Without new episodes, series is watched and hidden from Continue Watching
    expect(computeContinueWatching([s1e1, s1e2])).toHaveLength(0);

    // Now Season 2 Episode 1 & Episode 2 are released in catalog
    const catalogEpisodes: SeriesEpisodeRef[] = [
      { episodeId: "ep-1", seasonNumber: 1, episodeNumber: 1, title: "Pilot", watchUrl: "/watch/episode/ep-1" },
      { episodeId: "ep-2", seasonNumber: 1, episodeNumber: 2, title: "Finale", watchUrl: "/watch/episode/ep-2" },
      { episodeId: "ep-3", seasonNumber: 2, episodeNumber: 1, title: "Return", watchUrl: "/watch/episode/ep-3" },
      { episodeId: "ep-4", seasonNumber: 2, episodeNumber: 2, title: "Echoes", watchUrl: "/watch/episode/ep-4" },
    ];
    const catalogMap = new Map<string, readonly SeriesEpisodeRef[]>([
      ["series:dark-horizon", catalogEpisodes],
    ]);

    const cw = computeContinueWatching([s1e1, s1e2], { seriesCatalogMap: catalogMap });
    expect(cw).toHaveLength(1);
    expect(cw[0]?.isNextEpisodeOffer).toBe(true);
    expect(cw[0]?.isNewEpisodeReturn).toBe(true);
    expect(cw[0]?.seasonNumber).toBe(2);
    expect(cw[0]?.episodeNumber).toBe(1);
    expect(cw[0]?.watchUrl).toBe("/watch/episode/ep-3");

    const state = resolveTitleProgressState([s1e1, s1e2], {
      seriesSlug: "dark-horizon",
      seriesKey: "series:dark-horizon",
      mediaType: "series",
      catalogEpisodes,
    });
    expect(state.status).toBe("in_progress");
    expect(state.actionLabel).toBe("Play S2 E1");
  });

  it("rule 10 & resume rewind: rewinds ~5 seconds when resuming unfinished, starts at 0 with 'Watch again' when finished", () => {
    expect(computeResumePositionSeconds(2535, 5400)).toBe(2530);
    expect(computeResumePositionSeconds(3, 5400)).toBe(0);
    // Finished movie restarts from 0
    expect(computeResumePositionSeconds(5200, 5400)).toBe(0);
    expect(computeResumePositionSeconds(1200, 5400, { finished: true })).toBe(0);
    expect(formatTimestamp(2530)).toBe("42:10");
    expect(formatTimestamp(3725)).toBe("1:02:05");

    const finishedMovie = makeMovie({
      itemKey: buildMovieItemKey("done-movie"),
      slug: "done-movie",
      positionSeconds: 3500,
      durationSeconds: 3600,
      finished: true,
    });
    const status = resolveTitleProgressState([finishedMovie], {
      slug: "done-movie",
      mediaType: "movie",
    });
    expect(status.status).toBe("watched");
    expect(status.resumePositionSeconds).toBe(0);
    expect(status.actionLabel).toBe("Watch again");
    expect(status.watchUrl).toContain("start=0");
  });

  it("list ordering: orders most recently watched first, deduplicates series to one card, respects mediaType & limit 20", () => {
    const items: WatchHistoryItem[] = [];
    for (let i = 1; i <= 25; i++) {
      items.push(
        makeMovie({
          itemKey: buildMovieItemKey(`movie-${i}`),
          slug: `movie-${i}`,
          title: `Movie ${i}`,
          updatedAtMs: i * 1_000,
        }),
      );
    }
    const ep1 = makeEpisode({
      itemKey: buildEpisodeItemKey("ep-1"),
      episodeNumber: 1,
      updatedAtMs: 24_500,
    });
    const ep2 = makeEpisode({
      itemKey: buildEpisodeItemKey("ep-2"),
      episodeNumber: 2,
      episodeTitle: "Second Contact",
      watchUrl: "/watch/episode/ep-2",
      updatedAtMs: 26_000,
    });

    const cw = computeContinueWatching([...items, ep1, ep2]);
    expect(cw).toHaveLength(20);
    expect(cw[0]?.seriesTitle).toBe("Dark Horizon");
    expect(cw[0]?.episodeNumber).toBe(2);
    expect(cw[1]?.title).toBe("Movie 25");
    expect(cw[2]?.title).toBe("Movie 24");
    expect(cw.filter((x) => x.seriesKey === "series:dark-horizon")).toHaveLength(1);

    const moviesOnly = computeContinueWatching([...items, ep1, ep2], { mediaType: "movie" });
    expect(moviesOnly.every((x) => x.mediaType === "movie")).toBe(true);

    const seriesOnly = computeContinueWatching([...items, ep1, ep2], { mediaType: "episode" });
    expect(seriesOnly).toHaveLength(1);
    expect(seriesOnly[0]?.episodeNumber).toBe(2);
  });

  it("server safe Continue Watching helper filters unpublished titles and never returns video/playback URLs", () => {
    const visible = makeMovie({
      itemKey: buildMovieItemKey("visible-movie"),
      slug: "visible-movie",
      contentId: "id-visible",
      title: "Visible Movie",
      updatedAtMs: 2_000,
    });
    const hidden = makeMovie({
      itemKey: buildMovieItemKey("hidden-movie"),
      slug: "hidden-movie",
      contentId: "id-hidden",
      title: "Hidden Movie",
      updatedAtMs: 3_000,
    });
    // Simulate accidental extra field on raw record
    const withLeakedField = {
      ...visible,
      playback_url: "https://cdn.example.com/secret.mp4",
      videoUrl: "https://cdn.example.com/secret.m3u8",
    } as WatchHistoryItem;

    const result = buildSafeContinueWatchingList([withLeakedField, hidden], {
      unpublishedSlugs: new Set(["hidden-movie"]),
      unpublishedIds: new Set(["id-hidden"]),
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.title).toBe("Visible Movie");
    const serialized = JSON.stringify(result[0]);
    expect(serialized).not.toContain("playback_url");
    expect(serialized).not.toContain("secret.mp4");
    expect(serialized).not.toContain("secret.m3u8");
  });

  it("keeps Continue Watching and Recently Watched removals properly scoped", () => {
    const movie = makeMovie({ removedFromContinue: true, removedFromHistory: false });
    expect(computeContinueWatching([movie])).toHaveLength(0);
    expect(computeRecentlyWatched([movie])).toHaveLength(1);

    const fullyRemoved = makeMovie({ removedFromContinue: true, removedFromHistory: true });
    expect(computeContinueWatching([fullyRemoved])).toHaveLength(0);
    expect(computeRecentlyWatched([fullyRemoved])).toHaveLength(0);
  });

  it("never allows older playback data to overwrite newer progress during merge", () => {
    const newer = makeMovie({ positionSeconds: 1850, updatedAtMs: 50_000 });
    const older = makeMovie({ positionSeconds: 420, updatedAtMs: 20_000 });

    const mergedForward = mergeWatchHistoryItems([newer], [older]);
    expect(mergedForward[0]?.positionSeconds).toBe(1850);
    expect(mergedForward[0]?.updatedAtMs).toBe(50_000);

    const mergedReverse = mergeWatchHistoryItems([older], [newer]);
    expect(mergedReverse[0]?.positionSeconds).toBe(1850);
    expect(mergedReverse[0]?.updatedAtMs).toBe(50_000);
  });

  it("sanitizes unsafe URLs and formats episode codes, remaining times, and Start from Beginning links", () => {
    expect(sanitizeInternalPath("javascript:alert(1)", "/")).toBe("/");
    expect(sanitizeInternalPath("//evil.example/x", "/")).toBe("/");
    expect(sanitizeInternalPath("/watch/matrix", "/")).toBe("/watch/matrix");
    expect(sanitizeMediaUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeMediaUrl("https://cdn.example.com/poster.jpg")).toBe(
      "https://cdn.example.com/poster.jpg",
    );
    expect(buildStartFromBeginningUrl("/watch/matrix")).toBe("/watch/matrix?start=0");
    expect(buildStartFromBeginningUrl("/watch/title/foo?type=movie")).toBe(
      "/watch/title/foo?type=movie&start=0",
    );
    expect(formatEpisodeCode(2, 5)).toBe("S2 E5");
    expect(formatRemainingTime(45)).toBe("< 1 min left");
    expect(formatRemainingTime(1500)).toBe("25 min left");
    expect(formatRemainingTime(4500)).toBe("1 hr 15 min left");
  });
});

describe("nav-history back navigation and scroll restoration", () => {
  beforeEach(() => {
    _resetBrowseHistoryForTests();
  });

  it("preserves previous category, search text, filters, and selected season without duplicate entries", () => {
    recordBrowseLocation("/");
    recordBrowseLocation("/search?q=mat");
    recordBrowseLocation("/search?q=matrix&genre=sci-fi");
    recordBrowseLocation("/movie/the-matrix");

    expect(getPreWatchBrowseHref("/movie/the-matrix")).toBe("/movie/the-matrix");
    expect(hasInternalPreviousLocation("/movie/the-matrix")).toBe(true);

    const prev = popPreviousBrowseLocation("/movie/the-matrix", "/movies");
    expect(prev).toBe("/search?q=matrix&genre=sci-fi");
  });

  it("restores series details with selected season and falls back to details page when no prior page exists", () => {
    recordBrowseLocation("/series/dark-horizon?season=2");
    expect(getPreWatchBrowseHref("/series/dark-horizon")).toBe("/series/dark-horizon?season=2");

    _resetBrowseHistoryForTests();
    expect(getPreWatchBrowseHref("/movie/inception")).toBe("/movie/inception");
    expect(getPreWatchBrowseHref()).toBe("/");
  });

  it("saves and consumes per-route scroll positions cleanly", () => {
    saveScrollPosition("/movies?genre=action", 1420);
    markPendingScrollRestore("/movies?genre=action");
    expect(consumePendingScrollRestore("/movies?genre=action")).toBe(1420);
    expect(consumePendingScrollRestore("/movies?genre=action")).toBeNull();
  });
});
