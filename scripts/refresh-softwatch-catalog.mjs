#!/usr/bin/env node
// Performs a fast, high-coverage deep sweep of the SoftWatch backup catalog
// (dashboard + /api/movies + /api/series + 1-char + high-yield 2-char prefixes + VJ/year/word queries
// + series episode hydration) to work around SoftWatch's ~8 series / ~136 movie per-query search cap.
// Writes deduplicated standalone movies and complete multi-episode series to
// public/assets/aistudio/softwatch_catalog_index.json.

import fs from "node:fs";
import path from "node:path";

const BASE = "https://softwatch.ai.studio";
const OUT_PATH = path.resolve(process.cwd(), "public/assets/aistudio/softwatch_catalog_index.json");
const BUNDLED_OUT_PATH = path.resolve(process.cwd(), "src/lib/data/softwatch-catalog-index.json");
const SNAPSHOT_PATH = path.resolve(process.cwd(), "public/assets/aistudio/dashboard_96787ba3.json");

const CONCURRENCY = 16;

async function fetchJson(endpoint, timeoutMs = 8_000) {
  try {
    const res = await fetch(`${BASE}${endpoint}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": "MovieStream/1.0 (+https://moviestream.app)",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("json")) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function episodeCountOf(series) {
  const inline = (series.seasons || []).reduce((sum, s) => sum + (s.episodes?.length || 0), 0);
  return Math.max(inline, Number(series.totalEpisodesCount || 0));
}

function mergeSeries(prev, next) {
  if (!prev) return next;
  const prevInline = (prev.seasons || []).reduce((sum, s) => sum + (s.episodes?.length || 0), 0);
  const nextInline = (next.seasons || []).reduce((sum, s) => sum + (s.episodes?.length || 0), 0);
  const prevTotal = episodeCountOf(prev);
  const nextTotal = episodeCountOf(next);
  if (nextInline > prevInline || (nextInline === prevInline && nextTotal > prevTotal)) {
    return { ...prev, ...next, totalEpisodesCount: Math.max(prevTotal, nextTotal) };
  }
  return {
    ...next,
    ...prev,
    seasons: prev.seasons?.length ? prev.seasons : next.seasons,
    totalEpisodesCount: Math.max(prevTotal, nextTotal),
  };
}

function mergeMovie(prev, next) {
  if (!prev) return next;
  return {
    ...prev,
    ...next,
    playingurl: next.playingurl || prev.playingurl || next.videoUrl || prev.videoUrl || null,
    videoUrl: next.videoUrl || prev.videoUrl || next.playingurl || prev.playingurl || null,
    poster: next.poster || prev.poster,
    backdrop: next.backdrop || prev.backdrop,
    translator: next.translator || prev.translator,
    description: next.description || prev.description,
    genres: Array.from(new Set([...(prev.genres || []), ...(next.genres || [])])),
  };
}

async function runBatched(items, worker, concurrency = CONCURRENCY) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

function writeIndex(moviesById, seriesById) {
  const allSeries = [...seriesById.values()].sort((a, b) => {
    const diff = episodeCountOf(b) - episodeCountOf(a);
    if (diff !== 0) return diff;
    return String(a.title || "").localeCompare(String(b.title || ""));
  });

  const seriesEpisodeIds = new Set();
  for (const s of allSeries) {
    for (const sec of s.seasons || []) {
      for (const ep of sec.episodes || []) {
        if (ep?.id != null) seriesEpisodeIds.add(String(ep.id).trim());
      }
    }
  }

  const allMovies = [...moviesById.values()].filter((m) => {
    const id = String(m?.id ?? "").trim();
    if (!id || seriesEpisodeIds.has(id)) return false;
    return !(m.genres || []).some((g) => /^series$/i.test(String(g).trim()));
  });

  const totalEpisodes = allSeries.reduce(
    (sum, s) => sum + (s.seasons || []).reduce((acc, sec) => acc + (sec.episodes?.length || 0), 0),
    0,
  );
  const multiEpCount = allSeries.filter((s) => episodeCountOf(s) > 1).length;

  const payload = {
    harvestedAt: new Date().toISOString(),
    source: BASE,
    stats: {
      movies: allMovies.length,
      series: allSeries.length,
      multiEpisodeSeries: multiEpCount,
      episodes: totalEpisodes,
    },
    movies: allMovies,
    series: allSeries,
  };

  const serialized = JSON.stringify(payload);
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, serialized, "utf8");
  fs.mkdirSync(path.dirname(BUNDLED_OUT_PATH), { recursive: true });
  fs.writeFileSync(BUNDLED_OUT_PATH, serialized, "utf8");
  return {
    movies: allMovies.length,
    series: allSeries.length,
    multiEpCount,
    totalEpisodes,
    sizeKb: Math.round(fs.statSync(OUT_PATH).size / 1024),
  };
}

async function main() {
  const startedAt = Date.now();
  const moviesById = new Map();
  const seriesById = new Map();

  const ingestMovie = (m) => {
    if (m && m.id != null) {
      const id = String(m.id).trim();
      if (id) moviesById.set(id, mergeMovie(moviesById.get(id), m));
    }
  };
  const ingestSeries = (s) => {
    if (s && s.id != null) {
      const id = String(s.id).trim();
      if (id) seriesById.set(id, mergeSeries(seriesById.get(id), s));
    }
  };

  const fetchPagedList = async (basePath, key) => {
    const collected = [];
    const pageLimit = 200;
    let succeeded = false;
    for (let page = 1; page <= 50; page++) {
      const offset = (page - 1) * pageLimit;
      const res = await fetchJson(`${basePath}?limit=${pageLimit}&offset=${offset}&page=${page}`);
      const batch = Array.isArray(res?.[key]) ? res[key] : Array.isArray(res?.data) ? res.data : [];
      if (res && typeof res === "object") succeeded = true;
      if (batch.length === 0) break;
      collected.push(...batch);
      const hasMore = res?.hasMore === true || (typeof res?.total === "number" ? collected.length < res.total : batch.length >= pageLimit);
      if (!hasMore) break;
    }
    return { items: collected, succeeded };
  };

  const [dashboard, moviesApi, seriesApi] = await Promise.all([
    fetchJson("/api/dashboard"),
    fetchPagedList("/api/movies", "movies"),
    fetchPagedList("/api/series", "series"),
  ]);

  const liveFetchSucceeded = Boolean(
    (dashboard && typeof dashboard === "object") || moviesApi.succeeded || seriesApi.succeeded,
  );

  // Only fall back to existing seed files if every live upstream request failed
  if (!liveFetchSucceeded) {
    for (const seedFile of [OUT_PATH, SNAPSHOT_PATH]) {
      if (!fs.existsSync(seedFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(seedFile, "utf8"));
        if (Array.isArray(parsed.movies)) parsed.movies.forEach(ingestMovie);
        if (Array.isArray(parsed.series)) parsed.series.forEach(ingestSeries);
        for (const k of [
          "featured",
          "latestUploads",
          "popularMovies",
          "actionMovies",
          "sciFiMovies",
          "romanceDrama",
          "horrorThriller",
          "vjTranslated",
        ]) {
          for (const m of parsed[k] || []) ingestMovie(m);
        }
        for (const s of parsed.popularSeries || []) ingestSeries(s);
      } catch {
        // ignore invalid seed
      }
    }
  }

  if (dashboard && typeof dashboard === "object") {
    for (const k of [
      "featured",
      "latestUploads",
      "popularMovies",
      "actionMovies",
      "sciFiMovies",
      "romanceDrama",
      "horrorThriller",
      "vjTranslated",
    ]) {
      for (const m of dashboard[k] || []) ingestMovie(m);
    }
    for (const s of dashboard.popularSeries || []) ingestSeries(s);
  }
  for (const m of moviesApi.items) ingestMovie(m);
  for (const s of seriesApi.items) ingestSeries(s);

  // High-yield prefix & keyword list designed to bypass SoftWatch's ~8 series / ~136 movie cap in ~40s
  const highYieldQueries = Array.from(
    new Set([
      ..."abcdefghijklmnopqrstuvwxyz0123456789".split(""),
      // Consonant + vowel / digraph combinations covering >95% of English, Korean, Indian, Turkish, Luganda titles
      "ba", "be", "bi", "bl", "bo", "br", "bu",
      "ca", "ce", "ch", "ci", "cl", "co", "cr", "cu",
      "da", "de", "di", "do", "dr", "du",
      "fa", "fe", "fi", "fl", "fo", "fr", "fu",
      "ga", "ge", "gh", "gi", "go", "gr", "gu",
      "ha", "he", "hi", "ho", "hu",
      "ja", "je", "ji", "jo", "ju",
      "ka", "ke", "kh", "ki", "kn", "ko", "kr", "ku",
      "la", "le", "li", "lo", "lu",
      "ma", "me", "mi", "mo", "mu", "my",
      "na", "ne", "ni", "no", "nu",
      "pa", "pe", "ph", "pi", "pl", "po", "pr", "pu",
      "qu",
      "ra", "re", "ri", "ro", "ru",
      "sa", "sc", "se", "sh", "si", "sk", "sl", "sm", "sn", "so", "sp", "st", "su", "sw",
      "ta", "te", "th", "ti", "to", "tr", "tu", "tw",
      "va", "ve", "vi", "vo",
      "wa", "we", "wh", "wi", "wo", "wr",
      "ya", "ye", "yo", "yu",
      "za", "ze", "zi", "zo",
      // Common vowel openings
      "ab", "ac", "ad", "af", "ag", "al", "am", "an", "ap", "ar", "as", "at", "av", "aw",
      "ea", "ed", "el", "em", "en", "ep", "er", "es", "et", "ev", "ex",
      "ic", "id", "if", "il", "im", "in", "ir", "is", "it",
      "ob", "oc", "of", "ol", "om", "on", "op", "or", "os", "ou", "ov",
      "ul", "um", "un", "up", "ur", "us",
      // Top VJs & years & high-frequency title stems
      "vj junior", "vj emmy", "vj jingo", "vj ice p", "vj mark", "vj muba", "vj ulio",
      "vj ivo", "vj mox", "vj hd", "vj cabs", "vj banks", "vj tom", "vj eddy",
      "vj dan de", "vj soul", "vj kevin", "vj sammy", "vj baros", "vj nelly",
      "vj ghost", "vj ks", "vj kimuli", "vj jumpers", "vj shao khan", "vj uncle t",
      "vj little t", "vj aaron",
      "the ", "man ", "love", "kill", "dark", "king", "war ", "girl", "blood",
      "night", "dead", "last", "fire", "house", "secret", "shadow", "dragon",
      "black", "white", "world", "final", "heart", "dream", "legend", "story",
      "2026", "2025", "2024", "2023", "2022", "2021", "2020",
    ]),
  );

  console.log(`Running fast deep sweep (${highYieldQueries.length} queries @ concurrency ${CONCURRENCY})...`);
  await runBatched(highYieldQueries, async (q) => {
    const res = await fetchJson(`/api/search?q=${encodeURIComponent(q)}`, 8_000);
    if (!res || typeof res !== "object") return;
    (res.movies || []).forEach(ingestMovie);
    (res.series || []).forEach(ingestSeries);
  });

  // Hydrate full episode lists for any series where inline episodes < totalEpisodesCount
  const seriesNeedingDetail = [...seriesById.values()].filter((s) => {
    const inline = (s.seasons || []).reduce((sum, sec) => sum + (sec.episodes?.length || 0), 0);
    const total = Number(s.totalEpisodesCount || 0);
    return inline === 0 || (total > 0 && inline < total);
  });
  if (seriesNeedingDetail.length > 0) {
    console.log(`Hydrating full episode lists for ${seriesNeedingDetail.length} series...`);
    await runBatched(seriesNeedingDetail, async (s) => {
      const det = await fetchJson(`/api/series/${encodeURIComponent(String(s.id))}`, 8_000);
      if (det && det.id != null) ingestSeries(det);
    });
  }

  const summary = writeIndex(moviesById, seriesById);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(
    `Deep sweep complete in ${elapsedSec}s! Wrote ${OUT_PATH} (${summary.sizeKb} KB): ${summary.movies} movies, ${summary.series} series (${summary.multiEpCount} multi-episode), ${summary.totalEpisodes} episodes.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
