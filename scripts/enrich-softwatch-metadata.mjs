import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const CATALOG_PATH = path.join(ROOT, "src/lib/data/softwatch-catalog-index.json");
const CATALOG_PUBLIC_PATH = path.join(ROOT, "public/assets/aistudio/softwatch_catalog_index.json");
const DASHBOARD_PATH = path.join(ROOT, "src/lib/data/softwatch-dashboard-snapshot.json");
const DASHBOARD_PUBLIC_PATH = path.join(ROOT, "public/assets/aistudio/dashboard_96787ba3.json");

const CURRENT_YEAR = new Date().getUTCFullYear();
const MAX_VALID_YEAR = CURRENT_YEAR + 1;

const NON_GENRE_LABELS = new Set([
  "featured",
  "latest on munowatch",
  "latest uploads",
  "most liked",
  "you may also like",
  "favourites",
  "favorites",
  "series",
  "tv series",
  "movies",
  "movie",
  "vj translated",
  "translated",
  "popular",
  "trending",
]);

function normalizeTitle(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function stripTitleNoise(raw) {
  return String(raw || "")
    .replace(/\s*[\(\[]\s*(?:19|20)\d{2}\s*[\)\]]\s*$/g, "")
    .replace(/\s*(?:season|s)\s*\d+\s*[:\-]?\s*(?:episode|ep|e)\s*[:\-]?\s*\d+.*$/i, "")
    .replace(/\s*(?:episode|ep)\s*[:\-]?\s*\d+.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripLeadingThe(norm) {
  return norm.replace(/^the\s+/, "");
}

function extractYearFromUrlOrTitle(title, url) {
  const titleBracket = String(title || "").match(/[\(\[]\s*((?:19[5-9]|20[0-2])\d)\s*[\)\]]/);
  if (titleBracket) {
    const y = Number(titleBracket[1]);
    if (y >= 1950 && y <= MAX_VALID_YEAR) return y;
  }

  const rawUrl = String(url || "");
  if (!rawUrl) return null;
  let filename = rawUrl;
  try {
    filename = decodeURIComponent(rawUrl.split("?")[0].split("/").pop() || rawUrl);
  } catch {
    filename = rawUrl.split("?")[0].split("/").pop() || rawUrl;
  }
  // Remove extension and common resolution/codec tokens so 1080/720/264/265 never match
  const cleaned = filename
    .replace(/\.(mp4|mkv|avi|webm|mov)$/i, "")
    .replace(/(?:2160|1440|1080|720|480|360)p/gi, " ")
    .replace(/[xh]\.?26[45]/gi, " ")
    .replace(/10bit|aac5\.?1|ddp5\.?1|5\.1/gi, " ");

  const matches = [...cleaned.matchAll(/(?:^|[.\s_\-\(\[])((?:19[6-9]|20[0-2])\d)(?=$|[.\s_\-\)\]])/g)];
  if (matches.length === 0) return null;

  // Prefer the last standalone film year before quality/release tags (e.g. Title.2024.WEBRip)
  for (let i = matches.length - 1; i >= 0; i--) {
    const y = Number(matches[i][1]);
    if (y >= 1960 && y <= MAX_VALID_YEAR) {
      // Avoid matching the title itself when title is purely a year (e.g. "1917", "2012")
      const normT = normalizeTitle(title);
      if (normT === String(y)) continue;
      return y;
    }
  }
  return null;
}

function mapWikidataGenres(rawGenres) {
  const tokens = String(rawGenres || "")
    .split("|")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const out = new Set();
  for (const g of tokens) {
    if (/\b(science fiction|sci[- ]?fi|cyberpunk|space opera|dystopian|post[- ]?apocalyptic|time travel|alien)\b/.test(g)) {
      out.add("Sci-Fi");
    }
    if (/\b(horror|slasher|zombie|vampire|werewolf|ghost|monster|found footage|body horror|psychological horror|survival horror|occult|haunted)\b/.test(g)) {
      out.add("Horror");
    }
    if (/\b(thriller|suspense|neo[- ]?noir|noir|espionage|spy|conspiracy|heist|techno[- ]?thriller|psychological thriller|legal thriller|political thriller|erotic thriller)\b/.test(g)) {
      out.add("Thriller");
    }
    if (/\b(action|martial arts|kung fu|wuxia|superhero|disaster|swashbuckler|samurai|gun fu|spy film|chase|vigilante|assassin)\b/.test(g)) {
      out.add("Action");
    }
    if (/\b(adventure|survival film|treasure|quest|expedition|epic|road movie)\b/.test(g)) {
      out.add("Adventure");
    }
    if (/\b(animation|animated|anime|stop[- ]?motion|computer[- ]?animated|cartoon)\b/.test(g)) {
      out.add("Animation");
    }
    if (/\b(comedy|parody|satire|slapstick|sitcom|mockumentary|dark comedy|black comedy|rom[- ]?com|romantic comedy|buddy film|screwball|farce)\b/.test(g)) {
      out.add("Comedy");
    }
    if (/\b(crime|gangster|mafia|mob|heist|police|detective|whodunit|yakuza|hood film|true crime|procedural)\b/.test(g)) {
      out.add("Crime");
    }
    if (/\b(mystery|detective|whodunit)\b/.test(g)) {
      out.add("Mystery");
    }
    if (/\b(romance|romantic|love story|melodrama|chick flick)\b/.test(g)) {
      out.add("Romance");
    }
    if (/\b(fantasy|fairy tale|sword and sorcery|mytholog|dark fantasy|urban fantasy|supernatural)\b/.test(g)) {
      out.add("Fantasy");
    }
    if (/\b(documentary|docudrama|nature film|concert film)\b/.test(g)) {
      out.add("Documentary");
    }
    if (/\b(family|children|kids|coming[- ]?of[- ]?age|teen film|youth)\b/.test(g)) {
      out.add("Family");
    }
    if (/\b(history|historical|period drama|costume drama|biographical|biopic)\b/.test(g)) {
      out.add("History");
    }
    if (/\b(war|military|anti[- ]?war|world war)\b/.test(g)) {
      out.add("War");
    }
    if (/\b(western|spaghetti western)\b/.test(g)) {
      out.add("Western");
    }
    if (/\b(musical|music film|jukebox)\b/.test(g)) {
      out.add("Music");
    }
    if (/\b(sports|boxing|football|soccer|basketball|racing)\b/.test(g)) {
      out.add("Sport");
    }
    if (/\b(drama|dramatic|social drama|courtroom|medical drama|family drama|teen drama|political drama|crime drama|war drama|psychological drama)\b/.test(g)) {
      out.add("Drama");
    }
  }

  // Canonical ordering so primary genre is informative (e.g. Action/Horror/Sci-Fi/Comedy/Animation before generic Drama)
  const priority = [
    "Animation",
    "Action",
    "Sci-Fi",
    "Horror",
    "Thriller",
    "Crime",
    "Mystery",
    "Comedy",
    "Romance",
    "Fantasy",
    "Adventure",
    "War",
    "Western",
    "Documentary",
    "History",
    "Family",
    "Music",
    "Sport",
    "Drama",
  ];
  return priority.filter((g) => out.has(g)).slice(0, 4);
}

function normalizeTvMazeGenre(g) {
  const clean = String(g || "").trim();
  const lower = clean.toLowerCase();
  if (lower === "science-fiction" || lower === "sci fi" || lower === "science fiction") return "Sci-Fi";
  if (lower === "supernatural") return "Fantasy";
  if (lower === "espionage") return "Thriller";
  if (lower === "legal" || lower === "medical") return "Drama";
  if (lower === "food" || lower === "travel" || lower === "diy" || lower === "nature") return "Documentary";
  if (lower === "children" || lower === "anime") return lower === "anime" ? "Animation" : "Family";
  if (!clean || NON_GENRE_LABELS.has(lower)) return null;
  return clean;
}

function normalizeExistingGenres(genres) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(genres) ? genres : []) {
    const clean = String(raw || "").trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (NON_GENRE_LABELS.has(lower)) continue;
    const display = lower === "sci fi" || lower === "science fiction" ? "Sci-Fi" : clean;
    const key = display.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(display);
  }
  return out;
}

function scoreImdbCandidate(cand, normTitle, isSeries, hintYear) {
  const qid = String(cand.qid || "").toLowerCase();
  const q = String(cand.q || "").toLowerCase();
  const candTitle = normalizeTitle(cand.l);
  if (!cand.id || !candTitle) return -9999;

  // Exclude games, podcasts, music videos, people
  if (["videogame", "podcastseries", "podcastepisode", "musicvideo"].includes(qid)) return -9999;
  if (!String(cand.id).startsWith("tt")) return -9999;

  let score = 0;
  if (isSeries) {
    if (qid === "tvseries" || qid === "tvminiseries") score += 120;
    else if (q.includes("series")) score += 80;
    else return -9999;
  } else {
    if (qid === "movie" || qid === "tvmovie") score += 120;
    else if (qid === "video" || qid === "tvspecial") score += 60;
    else if (qid === "short") score -= 30;
    else if (q.includes("feature")) score += 100;
    else return -9999;
  }

  // Title similarity
  if (candTitle === normTitle) {
    score += 200;
  } else if (stripLeadingThe(candTitle) === stripLeadingThe(normTitle)) {
    score += 180;
  } else if (
    candTitle.startsWith(normTitle + " ") ||
    normTitle.startsWith(candTitle + " ")
  ) {
    // Allow subtitle omissions only lightly; heavily penalize sequel number mismatches
    const aNums = (normTitle.match(/\b\d+\b/g) || []).join(",");
    const bNums = (candTitle.match(/\b\d+\b/g) || []).join(",");
    if (aNums !== bNums) return -9999;
    const lenDiff = Math.abs(candTitle.length - normTitle.length);
    if (lenDiff > 16) score -= 40;
    else score += 70;
  } else {
    // Token Jaccard check
    const aToks = new Set(normTitle.split(" ").filter((t) => t.length > 1));
    const bToks = new Set(candTitle.split(" ").filter((t) => t.length > 1));
    if (aToks.size === 0 || bToks.size === 0) return -9999;
    let shared = 0;
    for (const t of aToks) if (bToks.has(t)) shared++;
    const jaccard = shared / (aToks.size + bToks.size - shared);
    if (jaccard < 0.72) return -9999;
    score += Math.round(jaccard * 110);
  }

  const candYear = Number(cand.y || 0);
  if (candYear && (candYear < 1920 || candYear > MAX_VALID_YEAR)) {
    score -= 200;
  }

  if (hintYear && candYear) {
    const diff = Math.abs(candYear - hintYear);
    if (diff === 0) score += 260;
    else if (diff === 1) score += 130;
    else if (diff === 2) score += 20;
    else score -= 240;
  } else if (candYear) {
    // Slightly prefer modern releases when choosing between identical-title remakes
    if (candYear >= 2000) score += 25;
    else if (candYear >= 1985) score += 12;
    else if (candYear < 1970) score -= 25;
  }

  // Popularity tie-breaker (lower rank = more popular)
  const rank = Number(cand.rank || 999999);
  if (rank > 0 && rank < 500000) {
    score += Math.max(0, Math.round(60 - Math.log10(rank + 1) * 10));
  }

  return score;
}

async function fetchJsonWithRetry(url, headers = {}, timeoutMs = 8000, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 429 || res.status >= 500) {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        return null;
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
      return null;
    }
  }
  return null;
}

async function lookupImdbSuggestion(rawTitle, isSeries, hintYear) {
  const clean = stripTitleNoise(rawTitle);
  const norm = normalizeTitle(clean);
  if (!norm) return null;

  const slug = norm.replace(/\s+/g, "_").slice(0, 60);
  const first = /^[a-z0-9]/.test(slug) ? slug[0] : "a";
  const url = `https://v3.sg.media-imdb.com/suggestion/${first}/${encodeURIComponent(slug)}.json`;
  const data = await fetchJsonWithRetry(url, { "User-Agent": "Mozilla/5.0" }, 6000, 1);
  const items = Array.isArray(data?.d) ? data.d : [];
  if (items.length === 0) return null;

  let best = null;
  let bestScore = -9999;
  for (const cand of items) {
    const s = scoreImdbCandidate(cand, norm, isSeries, hintYear);
    if (s > bestScore) {
      bestScore = s;
      best = cand;
    }
  }

  if (!best || bestScore < 200) return null;
  const year = Number(best.y || 0);
  return {
    imdbId: String(best.id),
    title: String(best.l || ""),
    year: year >= 1920 && year <= MAX_VALID_YEAR ? year : null,
    rank: Number(best.rank || 0),
    score: bestScore,
  };
}

async function lookupTvMaze(rawTitle) {
  const clean = stripTitleNoise(rawTitle);
  const norm = normalizeTitle(clean);
  if (!norm) return null;
  const data = await fetchJsonWithRetry(
    `https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(clean)}`,
    { "User-Agent": "MovieStream/1.0" },
    6000,
    1,
  );
  if (!data || !data.name) return null;
  const candNorm = normalizeTitle(data.name);
  if (candNorm !== norm && stripLeadingThe(candNorm) !== stripLeadingThe(norm)) return null;
  const ym = String(data.premiered || "").match(/^(\d{4})/);
  const year = ym ? Number(ym[1]) : null;
  const genres = Array.isArray(data.genres)
    ? data.genres.map(normalizeTvMazeGenre).filter(Boolean).slice(0, 4)
    : [];
  const country = data.network?.country?.name || data.webChannel?.country?.name || "";
  return { year, genres, country };
}

async function batchWikidataByImdb(imdbIds) {
  const result = new Map();
  const BATCH_SIZE = 70;
  for (let i = 0; i < imdbIds.length; i += BATCH_SIZE) {
    const batch = imdbIds.slice(i, i + BATCH_SIZE);
    const values = batch.map((id) => `"${id}"`).join(" ");
    const query = `
      SELECT ?imdb (MIN(YEAR(?date)) AS ?year) (SAMPLE(?countryLabel) AS ?country) (GROUP_CONCAT(DISTINCT ?genreLabel; separator="|") AS ?genres) WHERE {
        VALUES ?imdb { ${values} }
        ?item wdt:P345 ?imdb .
        OPTIONAL { ?item wdt:P577 ?date . }
        OPTIONAL { ?item wdt:P495 ?country . ?country rdfs:label ?countryLabel . FILTER(LANG(?countryLabel) = "en") }
        OPTIONAL { ?item wdt:P136 ?genre . ?genre rdfs:label ?genreLabel . FILTER(LANG(?genreLabel) = "en") }
      } GROUP BY ?imdb
    `;
    const url = "https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(query);
    const data = await fetchJsonWithRetry(
      url,
      { "User-Agent": "MovieStreamCatalogAudit/1.0 (https://moviestream.app)" },
      18000,
      2,
    );
    const bindings = data?.results?.bindings || [];
    for (const b of bindings) {
      const imdb = b.imdb?.value;
      if (!imdb) continue;
      const y = b.year?.value ? Number(b.year.value) : null;
      const genres = mapWikidataGenres(b.genres?.value || "");
      const country = b.country?.value ? String(b.country.value).trim() : "";
      result.set(imdb, {
        year: y && y >= 1920 && y <= MAX_VALID_YEAR ? y : null,
        genres,
        country,
      });
    }
    process.stdout.write(`  Wikidata batch ${Math.min(i + BATCH_SIZE, imdbIds.length)}/${imdbIds.length} (matched ${result.size})\n`);
    await new Promise((r) => setTimeout(r, 250));
  }
  return result;
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const results = new Array(items.length);
  async function worker() {
    while (true) {
      const myIdx = idx++;
      if (myIdx >= items.length) return;
      results[myIdx] = await fn(items[myIdx], myIdx);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

async function main() {
  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
  const dashboard = JSON.parse(fs.readFileSync(DASHBOARD_PATH, "utf8"));

  // Collect all unique lookup keys across both catalog and dashboard
  const lookupMap = new Map();
  const makeKey = (isSeries, title, hintYear) =>
    `${isSeries ? "s" : "m"}|${normalizeTitle(stripTitleNoise(title))}|${hintYear || ""}`;

  const registerMovie = (m) => {
    const title = String(m?.title || "").trim();
    if (!title) return;
    const hintYear = extractYearFromUrlOrTitle(title, m.playingurl || m.videoUrl || "");
    const key = makeKey(false, title, hintYear);
    if (!lookupMap.has(key)) {
      lookupMap.set(key, { key, isSeries: false, title, hintYear });
    }
  };

  const registerSeries = (s) => {
    const title = String(s?.title || "").trim();
    if (!title) return;
    const firstEp = s?.seasons?.[0]?.episodes?.[0];
    const hintYear = extractYearFromUrlOrTitle(title, firstEp?.playingurl || firstEp?.videoUrl || "");
    const key = makeKey(true, title, hintYear);
    if (!lookupMap.has(key)) {
      lookupMap.set(key, { key, isSeries: true, title, hintYear });
    }
  };

  for (const m of catalog.movies || []) registerMovie(m);
  for (const s of catalog.series || []) registerSeries(s);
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
    for (const m of dashboard[k] || []) registerMovie(m);
  }
  for (const s of dashboard.popularSeries || []) registerSeries(s);

  const queries = [...lookupMap.values()];
  console.log(`Unique titles to resolve: ${queries.length}`);

  // Stage 1: IMDb suggestions (exact IDs, years, popularity disambiguation)
  let done = 0;
  const imdbByKey = new Map();
  await runPool(queries, 10, async (q) => {
    const hit = await lookupImdbSuggestion(q.title, q.isSeries, q.hintYear);
    if (hit) imdbByKey.set(q.key, hit);
    done++;
    if (done % 200 === 0 || done === queries.length) {
      console.log(`  IMDb suggestion ${done}/${queries.length} (matched ${imdbByKey.size})`);
    }
  });

  // Stage 2: Batch Wikidata SPARQL by exact IMDb ID (P345) for real genres + country + release year check
  const uniqueImdbIds = [...new Set([...imdbByKey.values()].map((h) => h.imdbId))];
  console.log(`Querying Wikidata for ${uniqueImdbIds.length} unique IMDb IDs...`);
  const wikidataByImdb = await batchWikidataByImdb(uniqueImdbIds);

  // Stage 3: TVMaze fallback for series missing genres or year
  const seriesNeedingTvMaze = queries.filter((q) => {
    if (!q.isSeries) return false;
    const hit = imdbByKey.get(q.key);
    const wd = hit ? wikidataByImdb.get(hit.imdbId) : null;
    return !hit?.year || !wd || wd.genres.length === 0;
  });
  console.log(`Querying TVMaze fallback for ${seriesNeedingTvMaze.length} series...`);
  const tvMazeByKey = new Map();
  await runPool(seriesNeedingTvMaze, 6, async (q) => {
    const hit = await lookupTvMaze(q.title);
    if (hit) tvMazeByKey.set(q.key, hit);
  });
  console.log(`  TVMaze matched ${tvMazeByKey.size}/${seriesNeedingTvMaze.length}`);

  // Apply verified enrichment
  let movieYearUpdated = 0;
  let movieGenreUpdated = 0;
  let seriesYearUpdated = 0;
  let seriesGenreUpdated = 0;
  let totalMovies = 0;
  let totalSeries = 0;

  const enrichMovie = (m) => {
    totalMovies++;
    const title = String(m?.title || "").trim();
    const hintYear = extractYearFromUrlOrTitle(title, m.playingurl || m.videoUrl || "");
    const key = makeKey(false, title, hintYear);
    const imdb = imdbByKey.get(key) || null;
    const wd = imdb ? wikidataByImdb.get(imdb.imdbId) : null;
    const tv = null;

    // Best real year priority:
    // 1. IMDb exact matched year (when confident)
    // 2. Wikidata year
    // 3. Standalone URL/title film year
    // 4. Keep existing only if < CURRENT_YEAR (not SoftWatch placeholder 2026)
    const realYear =
      imdb?.year ||
      wd?.year ||
      hintYear ||
      (m.releaseYear && Number(m.releaseYear) < CURRENT_YEAR ? Number(m.releaseYear) : null);

    if (realYear && realYear !== Number(m.releaseYear)) {
      m.releaseYear = realYear;
      movieYearUpdated++;
    } else if (!realYear && Number(m.releaseYear) === CURRENT_YEAR) {
      // Leave SoftWatch's placeholder untouched only if truly unresolved
    }

    // Best real genres: Wikidata verified genres > cleaned existing real genres (strip Featured/etc.)
    const existingClean = normalizeExistingGenres(m.genres);
    let realGenres = [];
    if (wd && wd.genres.length > 0) {
      realGenres = wd.genres;
      movieGenreUpdated++;
    } else if (tv && tv.genres.length > 0) {
      realGenres = tv.genres;
      movieGenreUpdated++;
    } else if (existingClean.length > 0) {
      realGenres = existingClean;
    }

    if (realGenres.length > 0) {
      m.genres = realGenres;
    } else {
      m.genres = [];
    }

    if (wd?.country && !m.country) {
      m.country = wd.country;
    }
  };

  const enrichSeries = (s) => {
    totalSeries++;
    const title = String(s?.title || "").trim();
    const firstEp = s?.seasons?.[0]?.episodes?.[0];
    const hintYear = extractYearFromUrlOrTitle(title, firstEp?.playingurl || firstEp?.videoUrl || "");
    const key = makeKey(true, title, hintYear);
    const imdb = imdbByKey.get(key) || null;
    const wd = imdb ? wikidataByImdb.get(imdb.imdbId) : null;
    const tv = tvMazeByKey.get(key) || null;

    const realYear =
      imdb?.year ||
      tv?.year ||
      wd?.year ||
      hintYear ||
      (s.releaseYear && Number(s.releaseYear) < CURRENT_YEAR ? Number(s.releaseYear) : null);

    if (realYear && realYear !== Number(s.releaseYear)) {
      s.releaseYear = realYear;
      seriesYearUpdated++;
    }

    const existingClean = normalizeExistingGenres(s.genres);
    let realGenres = [];
    if (wd && wd.genres.length > 0) {
      realGenres = wd.genres;
      seriesGenreUpdated++;
    } else if (tv && tv.genres.length > 0) {
      realGenres = tv.genres;
      seriesGenreUpdated++;
    } else if (existingClean.length > 0) {
      realGenres = existingClean;
    }

    if (realGenres.length > 0) {
      s.genres = realGenres;
    } else {
      s.genres = ["Series"];
    }

    const country = wd?.country || tv?.country || "";
    if (country && !s.country) {
      s.country = country;
    }
  };

  for (const m of catalog.movies || []) enrichMovie(m);
  for (const s of catalog.series || []) enrichSeries(s);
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
    for (const m of dashboard[k] || []) enrichMovie(m);
  }
  for (const s of dashboard.popularSeries || []) enrichSeries(s);

  // Write both src/lib/data and public/assets/aistudio copies so they stay byte-identical
  const catalogJson = JSON.stringify(catalog);
  const dashboardJson = JSON.stringify(dashboard);
  fs.writeFileSync(CATALOG_PATH, catalogJson);
  fs.writeFileSync(CATALOG_PUBLIC_PATH, catalogJson);
  fs.writeFileSync(DASHBOARD_PATH, dashboardJson);
  fs.writeFileSync(DASHBOARD_PUBLIC_PATH, dashboardJson);

  // Summary report
  const catYears = {};
  const catGenres = {};
  let emptyGenreMovies = 0;
  for (const m of catalog.movies || []) {
    catYears[m.releaseYear] = (catYears[m.releaseYear] || 0) + 1;
    if (!m.genres || m.genres.length === 0) emptyGenreMovies++;
    else for (const g of m.genres) catGenres[g] = (catGenres[g] || 0) + 1;
  }

  console.log("\n=== ENRICHMENT SUMMARY ===");
  console.log({ totalMovies, movieYearUpdated, movieGenreUpdated, emptyGenreMovies });
  console.log({ totalSeries, seriesYearUpdated, seriesGenreUpdated });
  console.log(
    "Top movie years:",
    Object.entries(catYears)
      .sort((a, b) => Number(b[0]) - Number(a[0]))
      .slice(0, 15),
  );
  console.log(
    "Movie genre counts:",
    Object.entries(catGenres).sort((a, b) => b[1] - a[1]),
  );

  // Spot check famous & tricky titles
  const checks = [
    "Psychokinesis",
    "Ghost Train",
    "Meet Bill",
    "Balls of Fury",
    "Ricochet",
    "Twisters",
    "Brick",
    "The Six Triple Eight",
    "The Boys in the Boat",
    "Allied",
    "Cinderella",
    "Palm Springs",
    "Solo: A Star Wars Story",
    "Super 8",
    "A Quiet Place",
    "The Woman in Black",
    "Fountain of Youth",
    "Bright",
    "Survive",
    "Homeless to Harvard: The Liz Murray Story",
    "Temptation: Confessions of a Marriage Counselor",
  ];
  console.log("\n=== SPOT CHECKS ===");
  for (const name of checks) {
    const m = (catalog.movies || []).find((x) => x.title === name);
    if (m) console.log(`  ${m.title}: year=${m.releaseYear}, genres=${JSON.stringify(m.genres)}, country=${m.country || ""}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
