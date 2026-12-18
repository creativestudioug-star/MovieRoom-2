// Scrp HD Catalog & Search Proxy Endpoint: GET /api/scrphd/catalog
// Proxies allowlisted non-adult catalog home/search routes with server-side SCRAPERAPI_KEY.

import { createFileRoute } from "@tanstack/react-router";
import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import { fetchScrpHdCatalog } from "@/lib/scrphd.server";

function catalogJson(body: unknown, status: number, request: Request, ok = false): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": ok
        ? "public, max-age=30, stale-while-revalidate=60"
        : "private, no-store, no-cache",
      ...buildStrictCorsHeaders(request, ["GET", "OPTIONS"]),
    },
  });
}

export async function handleScrpHdCatalogRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: buildStrictCorsHeaders(request, ["GET", "OPTIONS"]),
    });
  }

  const url = new URL(request.url);
  const result = await fetchScrpHdCatalog({
    provider: url.searchParams.get("provider") ?? "netmirror",
    query: url.searchParams.get("q") ?? url.searchParams.get("query") ?? undefined,
    page: url.searchParams.get("page") ?? undefined,
  });

  return catalogJson(result, result.success ? 200 : result.status, request, result.success);
}

export const Route = createFileRoute("/api/scrphd/catalog")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => handleScrpHdCatalogRequest(request),
      GET: async ({ request }) => handleScrpHdCatalogRequest(request),
    },
  },
});
