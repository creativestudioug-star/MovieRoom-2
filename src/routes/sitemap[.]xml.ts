import { createFileRoute } from "@tanstack/react-router";
import { HIDE_ALL_PUBLIC_CATALOG } from "@/lib/catalog";
import { catalogCache } from "@/lib/cache.server";
import { getPublicSiteOrigin } from "@/lib/env.server";
import { loadLiveMunowatchCatalog } from "@/lib/munowatch-live.server";

const MAX_SITEMAP_URLS = 49_000;

type SitemapEntry = {
  path: string;
  changefreq: "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never";
  priority: string;
  lastmod?: string;
};

const STATIC_ROUTES: readonly SitemapEntry[] = [
  { path: "/", changefreq: "daily", priority: "1.0" },
  { path: "/movies", changefreq: "daily", priority: "0.9" },
  { path: "/series", changefreq: "daily", priority: "0.9" },
  { path: "/categories", changefreq: "weekly", priority: "0.8" },
  { path: "/nollywood", changefreq: "daily", priority: "0.8" },
  { path: "/originals", changefreq: "daily", priority: "0.8" },
  { path: "/sports", changefreq: "hourly", priority: "0.8" },
  { path: "/plans", changefreq: "weekly", priority: "0.8" },
  { path: "/app", changefreq: "monthly", priority: "0.7" },
  { path: "/about", changefreq: "monthly", priority: "0.5" },
  { path: "/help", changefreq: "monthly", priority: "0.5" },
  { path: "/contact", changefreq: "monthly", priority: "0.4" },
  { path: "/terms", changefreq: "yearly", priority: "0.3" },
  { path: "/privacy", changefreq: "yearly", priority: "0.3" },
];

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function formatLastMod(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString().slice(0, 10);
}

async function loadDynamicEntries(): Promise<SitemapEntry[]> {
  if (HIDE_ALL_PUBLIC_CATALOG) return [];

  return catalogCache.getOrLoad(
    "seo:sitemap:entries:v1",
    async () => {
      const seen = new Set<string>(STATIC_ROUTES.map((r) => r.path));
      const dynamic: SitemapEntry[] = [];

      const pushEntry = (
        kind: "movie" | "series",
        rawSlug: unknown,
        rawDate?: unknown,
      ): void => {
        if (dynamic.length + STATIC_ROUTES.length >= MAX_SITEMAP_URLS) return;
        if (typeof rawSlug !== "string") return;
        const slug = rawSlug.trim();
        if (!slug) return;
        const path = `/${kind}/${encodeURIComponent(slug)}`;
        if (seen.has(path)) return;
        seen.add(path);
        const lastmod = formatLastMod(rawDate);
        dynamic.push({
          path,
          changefreq: "weekly",
          priority: kind === "movie" ? "0.7" : "0.7",
          ...(lastmod ? { lastmod } : {}),
        });
      };

      const liveCatalog = await loadLiveMunowatchCatalog().catch(() => ({
        movies: [],
        series: [],
      }));

      for (const movie of liveCatalog.movies) {
        pushEntry("movie", movie.slug, movie.created_at);
      }
      for (const show of liveCatalog.series) {
        pushEntry("series", show.slug);
      }

      try {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: movieRows, error: movieErr } = await supabaseAdmin
          .from("movies")
          .select("slug, created_at")
          .eq("published", true)
          .limit(10000);
        if (!movieErr && Array.isArray(movieRows)) {
          for (const row of movieRows) {
            pushEntry("movie", row.slug, row.created_at);
          }
        }
      } catch {
        // Non-fatal: sitemap still serves static and live catalog entries.
      }

      try {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data: seriesRows, error: seriesErr } = await supabaseAdmin
          .from("series")
          .select("slug, created_at")
          .eq("published", true)
          .limit(5000);
        if (!seriesErr && Array.isArray(seriesRows)) {
          for (const row of seriesRows) {
            pushEntry("series", row.slug, row.created_at);
          }
        }
      } catch {
        // Non-fatal: sitemap still serves static and live catalog entries.
      }

      return dynamic;
    },
    { ttlMs: 3_600_000, staleTtlMs: 86_400_000 },
  );
}

function buildSitemapXml(origin: string, entries: readonly SitemapEntry[]): string {
  const safeOrigin = origin.replace(/\/+$/, "");
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ];

  for (const entry of entries) {
    lines.push("  <url>");
    lines.push(`    <loc>${escapeXml(`${safeOrigin}${entry.path}`)}</loc>`);
    if (entry.lastmod) {
      lines.push(`    <lastmod>${escapeXml(entry.lastmod)}</lastmod>`);
    }
    lines.push(`    <changefreq>${entry.changefreq}</changefreq>`);
    lines.push(`    <priority>${entry.priority}</priority>`);
    lines.push("  </url>");
  }

  lines.push("</urlset>");
  return `${lines.join("\n")}\n`;
}

async function handleSitemapRequest(request: Request): Promise<Response> {
  const origin = getPublicSiteOrigin(request);
  const dynamicEntries = await loadDynamicEntries().catch(() => []);
  const entries = [...STATIC_ROUTES, ...dynamicEntries].slice(0, MAX_SITEMAP_URLS);
  const xml = buildSitemapXml(origin, entries);

  const headers: HeadersInit = {
    "Content-Type": "application/xml; charset=utf-8",
    "Cache-Control": "public, max-age=3600, s-maxage=3600",
    "X-Robots-Tag": "noindex",
  };

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(xml, { status: 200, headers });
}

export const Route = createFileRoute("/sitemap.xml")({
  server: {
    handlers: {
      GET: ({ request }) => handleSitemapRequest(request),
      HEAD: ({ request }) => handleSitemapRequest(request),
    },
  },
});
