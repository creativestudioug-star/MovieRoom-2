import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  Calendar,
  Clapperboard,
  Film,
  FolderTree,
  Loader2,
  Mic2,
  Search,
  Star,
  Tag,
  Tv,
  X,
} from "lucide-react";
import {
  quickSearchQuery,
  searchLocalTranslatedCatalog,
  type QuickSearchItem,
  type QuickSearchShortcut,
} from "@/lib/catalog";
import { buildImageCandidateUrls, buildPosterFallbackUrl } from "@/lib/cdn";
import { fetchAxisSearchFn, type AxisSubject } from "@/lib/yocinema-axis.functions";
import {
  normalizeSearchCacheKey,
  readAxisSnapshot,
  searchLocalAxisSnapshots,
  writeAxisSnapshot,
} from "@/lib/axis-client-cache";
import { useAuth } from "@/hooks/use-auth";
import { useWatchProgressForTitle } from "@/hooks/use-watch-history";
import { WatchStatusOverlay } from "@/components/ms/WatchStatusOverlay";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

function SuggestionStatus({
  contentId,
  slug,
  detailPath,
  seriesSlug,
  mediaType,
}: {
  contentId?: string | null;
  slug?: string | null;
  detailPath?: string | null;
  seriesSlug?: string | null;
  mediaType: "movie" | "series";
}) {
  const status = useWatchProgressForTitle({ contentId, slug, detailPath, seriesSlug, mediaType });
  if (status.status === "none") return null;
  if (status.status === "watched") {
    return <WatchStatusOverlay status="watched" progressPercent={100} compact />;
  }
  return <WatchStatusOverlay status="in_progress" progressPercent={status.progressPercent} compact className="mt-1 max-w-[140px]" />;
}

function extractAxisYear(releaseDate?: string): string {
  if (!releaseDate) return "";
  const m = /^(\d{4})/.exec(releaseDate.trim());
  return m?.[1] ?? "";
}

function SuggestionThumb({ item }: { item: QuickSearchItem }) {
  const candidates = useMemo(() => {
    const fallback = buildPosterFallbackUrl({
      id: item.id,
      title: item.title,
      vj: item.vj_name,
      year: item.release_year,
      kind: item.kind === "series" ? "series" : "movie",
    });
    return buildImageCandidateUrls([item.poster_url, item.backdrop_url, fallback]);
  }, [item.id, item.title, item.vj_name, item.release_year, item.kind, item.poster_url, item.backdrop_url]);
  const [idx, setIdx] = useState(0);
  useEffect(() => {
    setIdx(0);
  }, [item.id, item.poster_url]);
  const src = candidates[idx] ?? null;

  if (!src) {
    return (
      <div className="flex h-12 w-8 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground/60">
        <Film className="size-4" />
      </div>
    );
  }
  return (
    <img
      key={`${item.id}-${idx}`}
      src={src}
      alt={item.title}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setIdx((n) => n + 1)}
      className="h-12 w-8 shrink-0 rounded bg-muted object-cover"
    />
  );
}

function AxisSuggestionThumb({ item }: { item: AxisSubject }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [item.subjectId, item.cover]);

  if (!item.cover || failed) {
    return (
      <div className="flex h-12 w-8 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground/60">
        <Film className="size-4" />
      </div>
    );
  }
  return (
    <img
      src={item.cover}
      alt={item.title}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="h-12 w-8 shrink-0 rounded bg-muted object-cover"
    />
  );
}

function shortcutSearchParams(shortcut: QuickSearchShortcut) {
  if (shortcut.kind === "genre") return { genre: shortcut.value };
  if (shortcut.kind === "category") return { category: shortcut.value };
  if (shortcut.kind === "vj") return { vj: shortcut.value };
  return { year: shortcut.value };
}

function ShortcutIcon({ kind }: { kind: QuickSearchShortcut["kind"] }) {
  if (kind === "genre") return <Tag className="size-3 text-primary" />;
  if (kind === "category") return <FolderTree className="size-3 text-primary" />;
  if (kind === "vj") return <Mic2 className="size-3 text-primary" />;
  return <Calendar className="size-3 text-primary" />;
}

export type GlobalSearchBarProps = {
  initialQuery?: string | undefined;
  initialOpen?: boolean | undefined;
  initialMobileOpen?: boolean | undefined;
  autoFocusDesktop?: boolean | undefined;
};

export function GlobalSearchBar({
  initialQuery = "",
  initialOpen = false,
  initialMobileOpen = false,
  autoFocusDesktop = false,
}: GlobalSearchBarProps = {}) {
  const navigate = useNavigate();
  const { user, contentPreference } = useAuth();
  const isNonTranslated = Boolean(user && contentPreference === "non_translated");
  const fetchAxisSearch = useServerFn(fetchAxisSearchFn);

  const [query, setQuery] = useState(initialQuery);
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery.trim());
  const [open, setOpen] = useState(initialOpen);
  const [mobileOpen, setMobileOpen] = useState(initialMobileOpen);
  const containerRef = useRef<HTMLDivElement>(null);
  const desktopInputRef = useRef<HTMLInputElement>(null);
  const mobileInputRef = useRef<HTMLInputElement>(null);

  const trimmedQuery = query.trim();

  useEffect(() => {
    if (!trimmedQuery) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmedQuery), 60);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery]);

  // Close dropdown on outside click or Escape
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setMobileOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setMobileOpen(false);
        desktopInputRef.current?.blur();
        mobileInputRef.current?.blur();
      } else if (
        e.key === "/" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !(
          document.activeElement instanceof HTMLInputElement ||
          document.activeElement instanceof HTMLTextAreaElement ||
          document.activeElement instanceof HTMLSelectElement ||
          (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable)
        )
      ) {
        e.preventDefault();
        if (window.innerWidth < 768) {
          setMobileOpen(true);
        } else {
          desktopInputRef.current?.focus();
          setOpen(true);
        }
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!mobileOpen) return;
    const timer = window.setTimeout(() => mobileInputRef.current?.focus(), 40);
    return () => window.clearTimeout(timer);
  }, [mobileOpen]);

  useEffect(() => {
    if (!autoFocusDesktop) return;
    const el = desktopInputRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    try {
      el.setSelectionRange(len, len);
    } catch {
      // Ignore input types that disallow selection ranges
    }
  }, [autoFocusDesktop]);

  // SoftWatch quick search (ONLY for translated preference or unauthenticated visitors)
  const translatedQuery = useQuery({
    ...quickSearchQuery(debouncedQuery),
    enabled: !isNonTranslated && debouncedQuery.length >= 1,
    placeholderData: keepPreviousData,
  });

  // YOCINEMA quick search (ONLY for non_translated preference — covers international & Nigerian titles)
  const normalizedAxisQuery = normalizeSearchCacheKey(debouncedQuery);
  const cachedQuickSearch = useMemo(
    () =>
      isNonTranslated && normalizedAxisQuery.length >= 1
        ? readAxisSnapshot<Awaited<ReturnType<typeof fetchAxisSearch>>>(
            `quick:${normalizedAxisQuery}`,
            1000 * 60 * 15,
          )
        : null,
    [isNonTranslated, normalizedAxisQuery],
  );

  const axisQuery = useQuery({
    queryKey: ["axis-search", "quick", normalizedAxisQuery],
    enabled: isNonTranslated && normalizedAxisQuery.length >= 1,
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 20,
    refetchOnWindowFocus: false,
    ...(cachedQuickSearch
      ? {
          initialData: cachedQuickSearch.data,
          initialDataUpdatedAt: cachedQuickSearch.updatedAt,
        }
      : {}),
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (signal.aborted) {
        throw new DOMException("Search cancelled", "AbortError");
      }
      const res = await fetchAxisSearch({ data: { q: debouncedQuery, limit: 50, feedMode: "any" } });
      if (signal.aborted) {
        throw new DOMException("Search cancelled", "AbortError");
      }
      if (res.ok) {
        writeAxisSnapshot(`quick:${normalizedAxisQuery}`, res);
      }
      return res;
    },
  });

  const isFetching = isNonTranslated ? axisQuery.isFetching : translatedQuery.isFetching;
  const isWaitingForDebounced = trimmedQuery.length > 0 && trimmedQuery !== debouncedQuery;

  // Instant (<1ms) client-side local matches from already-loaded homepage/catalog/snapshot data
  // so typing shows relevant titles immediately while the complete server query resolves.
  const localTranslatedItems = useMemo(
    () => (!isNonTranslated && trimmedQuery ? searchLocalTranslatedCatalog(trimmedQuery, 200) : []),
    [isNonTranslated, trimmedQuery],
  );
  const localAxisItems = useMemo(
    () => (isNonTranslated && trimmedQuery ? searchLocalAxisSnapshots(trimmedQuery, 50) : []),
    [isNonTranslated, trimmedQuery],
  );

  const submitSearch = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const trimmed = query.trim();
    setOpen(false);
    setMobileOpen(false);
    void navigate({ to: "/search", search: trimmed ? { q: trimmed } : {} });
  };

  const handleSelectItem = () => {
    setOpen(false);
    setMobileOpen(false);
  };

  const placeholderText = isNonTranslated
    ? "Search movies, series, anime, Nollywood…"
    : "Search movies, series, genre, VJ, year…";

  const renderNonTranslatedDropdown = () => {
    if (!trimmedQuery) return null;
    const res = axisQuery.data;
    const isFreshServerMatch =
      !isWaitingForDebounced && !axisQuery.isPlaceholderData && Boolean(res?.ok);
    const serverItems: AxisSubject[] = isFreshServerMatch && res && res.ok ? res.results : [];
    const items: AxisSubject[] = serverItems.length > 0 ? serverItems : localAxisItems;
    const totalMatches =
      isFreshServerMatch && res && res.ok ? res.total : localAxisItems.length;
    const showLoading = (isWaitingForDebounced || axisQuery.isFetching) && items.length === 0;

    return (
      <div className="mt-2 overflow-hidden rounded-xl border border-border bg-background/98 shadow-2xl">
        {showLoading ? (
          <div className="flex items-center justify-center gap-2 px-4 py-6 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            <span>Searching movies &amp; series…</span>
          </div>
        ) : items.length === 0 ? (
          <div className="px-4 py-5 text-center text-xs text-muted-foreground">
            No matches for &ldquo;{trimmedQuery}&rdquo;. Try another title or keyword.
          </div>
        ) : (
          <div className="max-h-[70vh] divide-y divide-border/50 overflow-y-auto">
            {items.map((item) => {
              const year = extractAxisYear(item.releaseDate);
              const ratingNum = Number(item.imdbRating);
              return (
                <Link
                  key={`${item.subjectId}-${item.detailPath}`}
                  to="/title/$detailPath"
                  params={{ detailPath: item.detailPath }}
                  onClick={handleSelectItem}
                  className="flex items-center gap-3 px-3 py-2 transition-colors hover:bg-surface"
                >
                  <AxisSuggestionThumb item={item} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {item.title}
                      </span>
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
                          item.type === "tv"
                            ? "bg-primary/20 text-primary"
                            : "bg-muted text-muted-foreground",
                        )}
                      >
                        {item.type === "tv" ? (
                          <>
                            <Tv className="size-2.5" /> Series
                          </>
                        ) : (
                          <>
                            <Clapperboard className="size-2.5" /> Movie
                          </>
                        )}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                      {year && <span>{year}</span>}
                      {ratingNum > 0 && (
                        <span className="inline-flex items-center gap-0.5">
                          <Star className="size-2.5 fill-gold text-gold" />
                          {ratingNum.toFixed(1)}
                        </span>
                      )}
                      {item.country && <span>{item.country}</span>}
                      {item.genre && <span className="truncate">{item.genre}</span>}
                    </div>
                    <SuggestionStatus
                      detailPath={item.detailPath}
                      mediaType={item.type === "tv" ? "series" : "movie"}
                    />
                  </div>
                </Link>
              );
            })}
          </div>
        )}

        {items.length > 0 && (
          <div className="flex items-center justify-between border-t border-border bg-surface/80 px-3 py-2 text-xs text-muted-foreground">
            <span className="truncate">Results for &ldquo;{trimmedQuery}&rdquo;</span>
            <span className="ml-2 shrink-0 font-medium text-foreground">
              {totalMatches > items.length
                ? `Showing ${items.length} of ${totalMatches}`
                : `${items.length} ${items.length === 1 ? "result" : "results"}`}
            </span>
          </div>
        )}
      </div>
    );
  };

  const renderTranslatedDropdown = () => {
    if (!trimmedQuery) return null;
    const data = translatedQuery.data;
    const isFreshServerMatch =
      !isWaitingForDebounced && !translatedQuery.isPlaceholderData && Boolean(data);
    const serverItems = isFreshServerMatch ? (data?.items ?? []) : [];
    const items = serverItems.length > 0 ? serverItems : localTranslatedItems;
    const shortcuts = isFreshServerMatch ? (data?.shortcuts ?? []) : [];
    const totalMatches = isFreshServerMatch
      ? (data?.totalMatches ?? 0)
      : localTranslatedItems.length;
    const showLoading = (isWaitingForDebounced || translatedQuery.isFetching) && items.length === 0;

    return (
      <div className="mt-2 overflow-hidden rounded-xl border border-border bg-background/98 shadow-2xl">
        {shortcuts.length > 0 && (
          <div className="border-b border-border/80 px-3 py-2">
            <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Quick Filters
            </p>
            <div className="flex flex-wrap gap-1.5">
              {shortcuts.map((s) => (
                <Link
                  key={`${s.kind}-${s.value}`}
                  to="/search"
                  search={shortcutSearchParams(s)}
                  onClick={handleSelectItem}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary/60 hover:bg-primary/15"
                >
                  <ShortcutIcon kind={s.kind} />
                  <span>{s.label}</span>
                  <span className="text-[10px] text-muted-foreground">({s.count})</span>
                </Link>
              ))}
            </div>
          </div>
        )}

        {showLoading ? (
          <div className="flex items-center justify-center gap-2 px-4 py-6 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            <span>Searching movies &amp; series…</span>
          </div>
        ) : items.length === 0 ? (
          <div className="px-4 py-5 text-center text-xs text-muted-foreground">
            No matches for &ldquo;{trimmedQuery}&rdquo;. Try another title, genre, VJ, or year.
          </div>
        ) : (
          <div className="max-h-[70vh] divide-y divide-border/50 overflow-y-auto">
            {items.map((item) => (
              <Link
                key={`${item.kind}-${item.id}`}
                to={item.kind === "series" ? "/series/$slug" : "/movie/$slug"}
                params={{ slug: item.slug }}
                onClick={handleSelectItem}
                className="flex items-center gap-3 px-3 py-2 transition-colors hover:bg-surface"
              >
                <SuggestionThumb item={item} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-foreground">
                      {item.title}
                    </span>
                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
                        item.kind === "series"
                          ? "bg-primary/20 text-primary"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {item.kind === "series" ? (
                        <>
                          <Tv className="size-2.5" /> Series
                        </>
                      ) : (
                        <>
                          <Clapperboard className="size-2.5" /> Movie
                        </>
                      )}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                    <span>{item.release_year}</span>
                    <span className="inline-flex items-center gap-0.5">
                      <Star className="size-2.5 fill-gold text-gold" />
                      {Number(item.rating).toFixed(1)}
                    </span>
                    {item.vj_name && <span>VJ {item.vj_name}</span>}
                    {item.genre_label && <span className="truncate">{item.genre_label}</span>}
                    {item.kind === "series" && item.episode_count ? (
                      <span>{item.episode_count} eps</span>
                    ) : null}
                  </div>
                  <SuggestionStatus
                    contentId={item.kind === "movie" ? item.id : null}
                    slug={item.kind === "movie" ? item.slug : null}
                    seriesSlug={item.kind === "series" ? item.slug : null}
                    mediaType={item.kind === "series" ? "series" : "movie"}
                  />
                </div>
              </Link>
            ))}
          </div>
        )}

        {items.length > 0 && (
          <div className="flex items-center justify-between border-t border-border bg-surface/80 px-3 py-2 text-xs text-muted-foreground">
            <span className="truncate">Results for &ldquo;{trimmedQuery}&rdquo;</span>
            <span className="ml-2 shrink-0 font-medium text-foreground">
              {totalMatches > items.length
                ? `Showing ${items.length} of ${totalMatches}`
                : `${items.length} ${items.length === 1 ? "result" : "results"}`}
            </span>
          </div>
        )}
      </div>
    );
  };

  const renderDropdown = () =>
    isNonTranslated ? renderNonTranslatedDropdown() : renderTranslatedDropdown();

  return (
    <div ref={containerRef} className="relative flex items-center">
      {/* Desktop inline search bar */}
      <form
        onSubmit={submitSearch}
        className="relative hidden md:block"
        role="search"
        aria-label="Search movies and series"
        data-form-type="other"
        suppressHydrationWarning
      >
        {isFetching && trimmedQuery ? (
          <Loader2 className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-primary" />
        ) : (
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        )}
        <input
          ref={desktopInputRef}
          type="search"
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          placeholder={placeholderText}
          aria-label="Search movies and series"
          autoComplete="off"
          data-lpignore="true"
          data-1p-ignore="true"
          data-bwignore="true"
          data-form-type="other"
          suppressHydrationWarning
          className={cn(
            "h-9 rounded-lg border border-border/80 bg-surface/90 pl-9 pr-8 text-sm text-foreground placeholder:text-muted-foreground outline-none transition-[width,border-color] duration-200 focus:border-primary/70 focus:ring-1 focus:ring-primary/40",
            open || query ? "w-48 lg:w-56 xl:w-72" : "w-40 lg:w-44 xl:w-60",
          )}
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery("");
              setDebouncedQuery("");
              desktopInputRef.current?.focus();
            }}
            aria-label="Clear search"
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        )}
        {open && trimmedQuery && (
          <div className="absolute right-0 top-full z-50 w-[26rem] max-w-[90vw]">
            {renderDropdown()}
          </div>
        )}
      </form>

      {/* Mobile search icon trigger */}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Search movies and series"
        aria-expanded={mobileOpen}
        className="size-9 sm:size-10 md:hidden"
        onClick={() => setMobileOpen((prev) => !prev)}
      >
        {mobileOpen ? <X className="size-5" /> : <Search className="size-5" />}
      </Button>

      {/* Mobile expandable search panel */}
      {mobileOpen && (
        <div className="fixed inset-x-0 top-16 z-50 border-b border-border bg-background/98 p-3 shadow-2xl md:hidden">
          <form
            onSubmit={submitSearch}
            className="relative"
            role="search"
            data-form-type="other"
            suppressHydrationWarning
          >
            {isFetching && trimmedQuery ? (
              <Loader2 className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-primary" />
            ) : (
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            )}
            <input
              ref={mobileInputRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={placeholderText}
              aria-label="Search movies and series"
              autoComplete="off"
              data-lpignore="true"
              data-1p-ignore="true"
              data-bwignore="true"
              data-form-type="other"
              suppressHydrationWarning
              className="h-11 w-full rounded-lg border border-border bg-surface pl-9 pr-9 text-base text-foreground placeholder:text-muted-foreground outline-none focus:border-primary"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setDebouncedQuery("");
                  mobileInputRef.current?.focus();
                }}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            )}
          </form>
          {renderDropdown()}
        </div>
      )}
    </div>
  );
}
