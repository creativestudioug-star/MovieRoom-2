import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { ContinueWatchingEntry, TitleProgressState } from "./watch-history";

const ContinueWatchingInputSchema = z
  .object({
    catalog: z.enum(["translated", "non_translated", "all"]).optional(),
    mediaType: z.enum(["movie", "episode", "all"]).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict()
  .optional();

const BatchTitlesInputSchema = z
  .object({
    titles: z
      .array(
        z
          .object({
            key: z.string().trim().min(1).max(220),
            contentId: z.string().trim().max(120).nullable().optional(),
            slug: z.string().trim().max(180).nullable().optional(),
            detailPath: z.string().trim().max(220).nullable().optional(),
            seriesSlug: z.string().trim().max(180).nullable().optional(),
            mediaType: z.enum(["movie", "series", "episode"]).optional(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();

/**
 * Single batched server function returning the authenticated user's ready-to-draw
 * Continue Watching list (filtered for visibility/content preference and checked for
 * newly added series episodes). Never returns video or playback URLs.
 */
export const getContinueWatchingFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => ContinueWatchingInputSchema.parse(d))
  .handler(async ({ data, context }): Promise<ContinueWatchingEntry[]> => {
    const { getServerContinueWatching } = await import("./watch-history.server");
    const { getUserContentPreference } = await import("./content-preference.server");

    let catalog = data?.catalog ?? "all";
    if (catalog === "all") {
      try {
        const pref = await getUserContentPreference(context.userId);
        if (pref === "translated" || pref === "non_translated") {
          catalog = pref;
        }
      } catch {
        // Keep "all" if preference lookup fails
      }
    }

    return getServerContinueWatching(context.userId, {
      catalog,
      mediaType: data?.mediaType ?? "all",
      limit: data?.limit ?? 20,
    });
  });

/**
 * Single batched server function returning watched / in-progress states for a list of
 * title IDs so browse, search, categories, and watchlist mark cards in one call.
 * Never returns video or playback URLs.
 */
export const getTitlesProgressFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => BatchTitlesInputSchema.parse(d))
  .handler(async ({ data, context }): Promise<Record<string, TitleProgressState>> => {
    const { getServerBatchTitleProgress } = await import("./watch-history.server");
    return getServerBatchTitleProgress(context.userId, data.titles);
  });
