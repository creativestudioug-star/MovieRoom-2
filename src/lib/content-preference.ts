// Shared types, validation, provider metadata, and route/cache helpers for MovieStream's Dual API Catalogue System.
// Translated Movies = SoftWatch (https://softwatch.ai.studio)
// Non-Translated Movies = YOCINEMA (https://axis.yocinema.dpdns.org)

export type ContentPreference = "translated" | "non_translated";

export const VALID_CONTENT_PREFERENCES = ["translated", "non_translated"] as const;

export function parseContentPreference(value: unknown): ContentPreference | null {
  if (value === "translated" || value === "non_translated") {
    return value;
  }
  return null;
}

export function isValidContentPreference(value: unknown): value is ContentPreference {
  return value === "translated" || value === "non_translated";
}

export const CATALOGUE_PROVIDERS: Record<
  ContentPreference,
  {
    preference: ContentPreference;
    title: string;
    shortLabel: string;
    providerName: string;
    providerLine: string;
    description: string;
    highlights: string[];
  }
> = {
  translated: {
    preference: "translated",
    title: "Translated Movies",
    shortLabel: "Translated",
    providerName: "MovieStream",
    providerLine: "MovieStream Translated Library.",
    description:
      "Luganda and VJ-translated movies and multi-episode TV series with translator search and curated collections.",
    highlights: [
      "Translated movies & full TV series",
      "Filter by VJ translator, genre & year",
      "Featured translated recommendations",
    ],
  },
  non_translated: {
    preference: "non_translated",
    title: "Non-Translated Movies",
    shortLabel: "Non-Translated",
    providerName: "MovieStream",
    providerLine: "MovieStream Originals Library.",
    description:
      "Original-language international movies, TV series, anime, Nigerian cinema, and live sports with multi-language subtitles.",
    highlights: [
      "Original-language movies, TV series & anime",
      "Dedicated Nigerian & Nollywood section",
      "Live sports, fixtures, replays & highlights",
    ],
  },
};

/**
 * React Query key prefixes that hold provider-specific catalogue, search, detail, or playback data.
 * Cleared immediately whenever a user switches their content_preference in Settings without logging out.
 */
export const PROVIDER_SCOPED_QUERY_KEYS = new Set([
  // SoftWatch (Translated)
  "homepage",
  "catalog-search-infinite",
  "catalog-summary",
  "quick-search",
  "movies",
  "movie",
  "similar-movies",
  "genres",
  "categories",
  "series",
  "series-list",
  "episode",
  "stream",
  "stream-ep",
  "continue",
  "yocinema-related",
  "yocinema-cast",
  // YOCINEMA (Non-Translated)
  "axis-home",
  "axis-filters",
  "axis-trending",
  "axis-browse",
  "axis-search",
  "axis-suggest",
  "axis-details",
  "axis-nollywood",
  "axis-search-nigeria",
  "axis-stream",
  "axis-captions",
  "axis-sports-home-strip",
  "axis-sports-feed",
  "axis-sports-event-public",
  "axis-sports-live",
]);

/** Routes that should NEVER trigger the mandatory post-login catalogue selection redirect. */
export function isCatalogueSelectionExemptPath(pathname: string): boolean {
  return (
    pathname === "/choose-catalogue" ||
    pathname.startsWith("/choose-catalogue/") ||
    pathname === "/auth" ||
    pathname.startsWith("/auth/") ||
    pathname === "/register" ||
    pathname === "/forgot-password" ||
    pathname === "/reset-password" ||
    pathname === "/maintenance" ||
    pathname.startsWith("/maintenance/") ||
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname === "/privacy" ||
    pathname === "/terms" ||
    pathname === "/about" ||
    pathname === "/help" ||
    pathname === "/contact"
  );
}

/** Routes that belong strictly to the Translated (SoftWatch) catalogue. */
export function isTranslatedOnlyPath(pathname: string): boolean {
  return (
    pathname === "/categories" ||
    pathname.startsWith("/movie/") ||
    pathname.startsWith("/series/") ||
    pathname.startsWith("/watch/episode/") ||
    (pathname.startsWith("/watch/") &&
      !pathname.startsWith("/watch/title/") &&
      !pathname.startsWith("/watch/rivestream"))
  );
}

/** Routes that belong strictly to the Non-Translated (YOCINEMA) catalogue. */
export function isNonTranslatedOnlyPath(pathname: string): boolean {
  return (
    pathname === "/originals" ||
    pathname.startsWith("/originals/") ||
    pathname === "/nollywood" ||
    pathname.startsWith("/nollywood/") ||
    pathname.startsWith("/title/") ||
    pathname.startsWith("/watch/title/") ||
    pathname === "/sports" ||
    pathname.startsWith("/sports/")
  );
}

export function getProviderMismatchCopy(required: ContentPreference): {
  title: string;
  description: string;
  switchLabel: string;
} {
  if (required === "translated") {
    return {
      title: "Translated Movies Only",
      description:
        "This content belongs to Translated Movies. Your account is currently set to Non-Translated Movies.",
      switchLabel: "Switch to Translated Movies",
    };
  }
  return {
    title: "Non-Translated Movies Only",
    description:
      "This content belongs to Non-Translated Movies. Your account is currently set to Translated Movies.",
    switchLabel: "Switch to Non-Translated Movies",
  };
}
