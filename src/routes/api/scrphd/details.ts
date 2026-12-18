// Scrp HD Title Details & Episode Listing Endpoint: GET /api/scrphd/details
// Returns normalized metadata, seasons, episodes, and link options without pre-extracting streams.

import { createFileRoute } from "@tanstack/react-router";
import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import { fetchScrpHdDetails } from "@/lib/scrphd.server";

function detailsJson(body: unknown, status: number, request: Request, ok = false): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": ok
        ? "public, max-age=60, stale-while-revalidate=120"
        : "private, no-store, no-cache",
      ...buildStrictCorsHeaders(request, ["GET", "OPTIONS"]),
    },
  });
}

export async function handleScrpHdDetailsRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: buildStrictCorsHeaders(request, ["GET", "OPTIONS"]),
    });
  }

  const url = new URL(request.url);
  const result = await fetchScrpHdDetails({
    provider: url.searchParams.get("provider") ?? undefined,
    id: url.searchParams.get("id") ?? undefined,
    url: url.searchParams.get("url") ?? undefined,
    title: url.searchParams.get("title") ?? undefined,
    seasonLink: url.searchParams.get("seasonLink") ?? url.searchParams.get("link") ?? undefined,
  });

  return detailsJson(result, result.success ? 200 : result.status, request, result.success);
}

export const Route = createFileRoute("/api/scrphd/details")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => handleScrpHdDetailsRequest(request),
      GET: async ({ request }) => handleScrpHdDetailsRequest(request),
    },
  },
});
