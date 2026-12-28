import { createFileRoute } from "@tanstack/react-router";
import { getPublicSiteOrigin } from "@/lib/env.server";

const DISALLOW_PATHS = [
  "/admin",
  "/account",
  "/checkout",
  "/watch",
  "/referrals",
  "/api/",
  "/auth",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/maintenance",
  "/search",
] as const;

function buildRobotsTxt(origin: string): string {
  const safeOrigin = origin.replace(/\/+$/, "");
  const disallowLines = DISALLOW_PATHS.map((path) => `Disallow: ${path}`);

  return [
    "User-agent: Googlebot",
    "Allow: /",
    ...disallowLines,
    "",
    "User-agent: Bingbot",
    "Allow: /",
    ...disallowLines,
    "",
    "User-agent: Twitterbot",
    "Allow: /",
    "",
    "User-agent: facebookexternalhit",
    "Allow: /",
    "",
    "User-agent: *",
    "Allow: /",
    ...disallowLines,
    "",
    `Sitemap: ${safeOrigin}/sitemap.xml`,
    "",
  ].join("\n");
}

function handleRobotsRequest(request: Request): Response {
  const origin = getPublicSiteOrigin(request);
  const body = buildRobotsTxt(origin);
  const headers: HeadersInit = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "public, max-age=3600, s-maxage=3600",
  };

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(body, { status: 200, headers });
}

export const Route = createFileRoute("/robots.txt")({
  server: {
    handlers: {
      GET: ({ request }) => handleRobotsRequest(request),
      HEAD: ({ request }) => handleRobotsRequest(request),
    },
  },
});
