import { describe, expect, it, beforeEach } from "vitest";
import {
  buildAxisEpisodeItemKey,
  buildEpisodeItemKey,
  buildMovieItemKey,
  buildStartFromBeginningUrl,
  computeContinueWatching,
  computeRecentlyWatched,
  formatRemainingTime,
  isCompletedProgress,
  isEligibleForHistory,
  mergeWatchHistoryItems,
  sanitizeInternalPath,
  sanitizeMediaUrl,
  type WatchHistoryItem,
} from "./watch-history";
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
  it("requires at least 30 seconds of playback before adding content", () => {
    expect(isEligibleForHistory(0, 3600)).toBe(false);
    expect(isEligibleForHistory(29, 3600)).toBe(false);
    expect(isEligibleForHistory(30, 3600)).toBe(true);

    const shortMovie = makeMovie({ positionSeconds: 25, durationSeconds: 3600 });
    expect(computeContinueWatching([shortMovie])).toHaveLength(0);
    expect(computeRecentlyWatched([shortMovie])).toHaveLength(0);
  });

  it("marks movies completed at 95%, removes them from Continue Watching, and retains them in Recently Watched", () => {
    expect(isCompletedProgress(94, 100)).toBe(false);
    expect(isCompletedProgress(95, 100)).toBe(true);
    expect(isCompletedProgress(3420, 3600)).toBe(true);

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

    const cw = computeContinueWatching([unfinished, completed]);
    expect(cw.map((i) => i.title)).toEqual(["Unfinished"]);
    expect(cw[0]?.progressPercent).toBe(50);
    expect(cw[0]?.remainingSeconds).toBe(1800);

    const rw = computeRecentlyWatched([unfinished, completed]);
    expect(rw.map((i) => i.title)).toEqual(["Completed", "Unfinished"]);
    expect(rw[0]?.completed).toBe(true);
    expect(rw[1]?.completed).toBe(false);
  });

  it("displays only one Continue Watching card per TV series showing the latest unfinished episode", () => {
    const ep1 = makeEpisode({
      itemKey: buildEpisodeItemKey("ep-1"),
      episodeNumber: 1,
      episodeTitle: "Pilot",
      positionSeconds: 1200,
      durationSeconds: 2400,
      updatedAtMs: 1_000,
    });
    const ep2 = makeEpisode({
      itemKey: buildEpisodeItemKey("ep-2"),
      episodeNumber: 2,
      episodeTitle: "Second Contact",
      watchUrl: "/watch/episode/ep-2",
      positionSeconds: 600,
      durationSeconds: 2400,
      updatedAtMs: 5_000,
    });

    const cw = computeContinueWatching([ep1, ep2]);
    expect(cw).toHaveLength(1);
    expect(cw[0]?.episodeNumber).toBe(2);
    expect(cw[0]?.positionSeconds).toBe(600);
    expect(cw[0]?.watchUrl).toBe("/watch/episode/ep-2");
    expect(cw[0]?.isNextEpisodeOffer).toBe(false);

    // Recently Watched keeps individual episodes (newest first, no duplicates)
    const rw = computeRecentlyWatched([ep1, ep2]);
    expect(rw).toHaveLength(2);
    expect(rw.map((r) => r.episodeNumber)).toEqual([2, 1]);
  });

  it("automatically offers the next episode at >= 95%, including Episode 1 of the next season", () => {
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
        title: "Episode 1",
        seasonNumber: 2,
        episodeNumber: 1,
        thumbnailUrl: "/api/poster?id=s2e1",
      },
    });

    const cw = computeContinueWatching([season1Finale], { catalog: "non_translated" });
    expect(cw).toHaveLength(1);
    expect(cw[0]?.isNextEpisodeOffer).toBe(true);
    expect(cw[0]?.seasonNumber).toBe(2);
    expect(cw[0]?.episodeNumber).toBe(1);
    expect(cw[0]?.watchUrl).toContain("season=2&episode=1");
  });

  it("removes a TV series from Continue Watching once its final episode reaches >= 95%", () => {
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

    // Still present in Recently Watched as completed
    const rw = computeRecentlyWatched([finalEp]);
    expect(rw).toHaveLength(1);
    expect(rw[0]?.completed).toBe(true);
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

  it("sanitizes unsafe URLs and builds Start from Beginning links safely", () => {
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
    expect(formatRemainingTime(45)).toBe("< 1m left");
    expect(formatRemainingTime(1500)).toBe("25m left");
    expect(formatRemainingTime(4500)).toBe("1h 15m left");
  });
});

describe("nav-history back navigation and scroll restoration", () => {
  beforeEach(() => {
    _resetBrowseHistoryForTests();
  });

  it("preserves previous category, search text, filters, and selected season without duplicate entries", () => {
    recordBrowseLocation("/");
    recordBrowseLocation("/search?q=mat");
    recordBrowseLocation("/search?q=matrix&genre=sci-fi"); // updates top in-place!
    recordBrowseLocation("/movie/the-matrix");

    expect(getPreWatchBrowseHref("/movie/the-matrix")).toBe("/movie/the-matrix");
    expect(hasInternalPreviousLocation("/movie/the-matrix")).toBe(true);

    // Back from movie details restores exact search query & filter
    const prev = popPreviousBrowseLocation("/movie/the-matrix", "/movies");
    expect(prev).toBe("/search?q=matrix&genre=sci-fi");
  });

  it("restores series details with selected season and falls back to details page when no prior page exists", () => {
    recordBrowseLocation("/series/dark-horizon?season=2");
    expect(getPreWatchBrowseHref("/series/dark-horizon")).toBe("/series/dark-horizon?season=2");

    // Deep-link direct landing with no prior internal page falls back to details page (not homepage)
    _resetBrowseHistoryForTests();
    expect(getPreWatchBrowseHref("/movie/inception")).toBe("/movie/inception");
    expect(getPreWatchBrowseHref()).toBe("/");
  });

  it("saves and consumes per-route scroll positions cleanly", () => {
    saveScrollPosition("/movies?genre=action", 1420);
    markPendingScrollRestore("/movies?genre=action");
    expect(consumePendingScrollRestore("/movies?genre=action")).toBe(1420);
    // Consumed once
    expect(consumePendingScrollRestore("/movies?genre=action")).toBeNull();
  });
});
