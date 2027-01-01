import { createFileRoute } from "@tanstack/react-router";
import { AXIS_NON_TRANSLATED_ENABLED, HIDE_ALL_PUBLIC_CATALOG } from "@/lib/catalog";
import { isAllowedAxisMediaUrl, srtToVtt } from "@/lib/yocinema-axis.server";

async function handleSubtitleRequest(request: Request, headOnly: boolean): Promise<Response> {
  if (HIDE_ALL_PUBLIC_CATALOG || !AXIS_NON_TRANSLATED_ENABLED) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "Non-Translated subtitle service is disabled.",
        code: "API_DISCONNECTED",
      }),
      {
        status: 410,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      },
    );
  }

  const reqUrl = new URL(request.url);
  const rawTarget = reqUrl.searchParams.get("url")?.trim() ?? "";
  if (!rawTarget || !isAllowedAxisMediaUrl(rawTarget)) {
    return new Response("Invalid subtitle URL", {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  if (headOnly) {
    return new Response(null, {
      status: 200,
      headers: {
        "content-type": "text/vtt; charset=utf-8",
        "cache-control": "public, max-age=1800",
        "x-content-type-options": "nosniff",
      },
    });
  }

  const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;
  const MAX_REDIRECTS = 3;

  try {
    let currentUrl = rawTarget;
    let upstream: Response | null = null;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: { Accept: "text/plain, text/vtt, application/x-subrip, */*" },
        signal: AbortSignal.timeout(15_000),
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location")?.trim();
        if (!location || hop === MAX_REDIRECTS) {
          return new Response("Invalid subtitle redirect", {
            status: 502,
            headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
          });
        }
        const resolved = new URL(location, currentUrl).toString();
        if (!isAllowedAxisMediaUrl(resolved)) {
          return new Response("Disallowed subtitle redirect target", {
            status: 400,
            headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
          });
        }
        currentUrl = resolved;
        continue;
      }

      upstream = res;
      break;
    }

    if (!upstream || !upstream.ok) {
      return new Response("Subtitle unavailable", {
        status: upstream?.status === 410 ? 410 : 502,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }

    const declaredLen = Number.parseInt(upstream.headers.get("content-length") ?? "", 10);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_SUBTITLE_BYTES) {
      return new Response("Subtitle file too large", {
        status: 413,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }

    const buf = new Uint8Array(await upstream.arrayBuffer());
    if (buf.byteLength > MAX_SUBTITLE_BYTES) {
      return new Response("Subtitle file too large", {
        status: 413,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const rawText = new TextDecoder("utf-8").decode(buf);
    const body = rawText.trimStart().startsWith("WEBVTT") ? rawText : srtToVtt(rawText);

    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/vtt; charset=utf-8",
        "cache-control": "public, max-age=1800, s-maxage=1800",
        "x-content-type-options": "nosniff",
      },
    });
  } catch {
    return new Response("Subtitle fetch timed out", {
      status: 504,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
}

export const Route = createFileRoute("/api/yocinema-axis/subtitle")({
  server: {
    handlers: {
      GET: async ({ request }) => handleSubtitleRequest(request, false),
      HEAD: async ({ request }) => handleSubtitleRequest(request, true),
    },
  },
});
