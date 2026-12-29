import { createServerFn } from "@tanstack/react-start";
import { isSafePublicSupabaseKey } from "./supabase-config";

export type PublicSupabaseRuntimeConfig = {
  url: string | null;
  publishableKey: string | null;
  bunnyCdnOrigin?: string | null;
  cfImageResizing?: boolean;
  canonicalOrigin?: string;
};

/**
 * Returns ONLY public, browser-safe runtime details (Supabase project URL + publishable/anon key,
 * optional public Bunny.net Pull Zone CDN hostname, Cloudflare Image Resizing toggle, and canonical origin).
 * Never returns service-role keys, secret keys, or database passwords.
 */
const NON_CLOUDFLARE_PREVIEW_HOST_RE =
  /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|.*\.run\.app)$/i;

function isRequestBehindCloudflare(request: Request | undefined): boolean {
  if (!request) return true;
  if (request.headers.get("cf-ray")) return true;
  try {
    const rawHost =
      request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
      request.headers.get("host")?.split(",")[0]?.trim() ||
      new URL(request.url).hostname;
    const hostOnly = rawHost.split(":")[0]?.trim().toLowerCase() ?? "";
    if (NON_CLOUDFLARE_PREVIEW_HOST_RE.test(hostOnly)) return false;
  } catch {
    // default to configured env flag
  }
  return true;
}

export const getPublicSupabaseRuntimeConfig = createServerFn({ method: "GET" }).handler(
  async (): Promise<PublicSupabaseRuntimeConfig> => {
    const [
      { resolveServerSupabaseConfig },
      { getBunnyCdnOriginServer, isCloudflareImageResizingEnabledServer },
      { resolveCanonicalOrigin },
      { getRequest },
    ] = await Promise.all([
      import("./supabase-url.server"),
      import("./env.server"),
      import("./movie-isr.server"),
      import("@tanstack/react-start/server"),
    ]);
    let request: Request | undefined;
    try {
      request = getRequest();
    } catch {
      request = undefined;
    }
    const cfg = resolveServerSupabaseConfig();
    const safeKey =
      cfg.publishableKey && isSafePublicSupabaseKey(cfg.publishableKey)
        ? cfg.publishableKey
        : null;
    const cfImageResizing =
      isCloudflareImageResizingEnabledServer() && isRequestBehindCloudflare(request);
    return {
      url: cfg.url,
      publishableKey: safeKey,
      bunnyCdnOrigin: getBunnyCdnOriginServer(),
      cfImageResizing,
      canonicalOrigin: resolveCanonicalOrigin(request),
    };
  },
);
