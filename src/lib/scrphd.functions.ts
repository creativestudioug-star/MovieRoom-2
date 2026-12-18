// TanStack Start server functions for Scrp HD (ScraperAPI / ScreenScape API) catalog, playback & Admin controls.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type {
  ScrpHdAuthorizedPlaybackResult,
  ScrpHdCatalogProviderId,
  ScrpHdCatalogResult,
  ScrpHdDetailsResult,
  ScrpHdNormalizedDetails,
  ScrpHdNormalizedEpisode,
  ScrpHdNormalizedItem,
  ScrpHdNormalizedSource,
  ScrpHdNormalizedSubtitle,
  ScrpHdProviderConfig,
  ScrpHdProviderId,
  ScrpHdPublicConfig,
  ScrpHdStreamFormat,
} from "./scrphd.server";

export type {
  ScrpHdAuthorizedPlaybackResult,
  ScrpHdCatalogProviderId,
  ScrpHdCatalogResult,
  ScrpHdDetailsResult,
  ScrpHdNormalizedDetails,
  ScrpHdNormalizedEpisode,
  ScrpHdNormalizedItem,
  ScrpHdNormalizedSource,
  ScrpHdNormalizedSubtitle,
  ScrpHdProviderConfig,
  ScrpHdProviderId,
  ScrpHdPublicConfig,
  ScrpHdStreamFormat,
};

const CatalogSchema = z.object({
  provider: z.string().trim().max(40).optional(),
  query: z.string().trim().max(120).optional(),
  page: z.number().int().min(1).max(50).optional(),
});

const DetailsSchema = z.object({
  provider: z.string().trim().max(40),
  id: z.string().trim().max(200).optional(),
  url: z.string().trim().max(2048).optional(),
  title: z.string().trim().max(200).optional(),
  seasonLink: z.string().trim().max(120).optional(),
});

const AdminUpdateConfigSchema = z.object({
  enabled: z.boolean().optional(),
  movieEnabled: z.boolean().optional(),
  tvEnabled: z.boolean().optional(),
  downloadsEnabled: z.boolean().optional(),
  baseUrl: z.string().trim().max(255).nullable().optional(),
});

const AdminTestSchema = z.object({
  provider: z.string().trim().max(40).optional(),
  tmdbId: z.number().int().positive().max(99_999_999).optional(),
  type: z.enum(["movie", "tv"]).optional(),
  query: z.string().trim().max(80).optional(),
});

export const getScrpHdPublicConfigFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<ScrpHdPublicConfig> => {
    const { getScrpHdConfig, toPublicScrpHdConfig } = await import("./scrphd.server");
    const cfg = await getScrpHdConfig();
    return toPublicScrpHdConfig(cfg);
  },
);

export const getScrpHdCatalogFn = createServerFn({ method: "GET" })
  .inputValidator((raw: unknown) => CatalogSchema.parse(raw ?? {}))
  .handler(async ({ data }): Promise<ScrpHdCatalogResult> => {
    const { fetchScrpHdCatalog } = await import("./scrphd.server");
    return fetchScrpHdCatalog({
      provider: data.provider,
      query: data.query,
      page: data.page,
    });
  });

export const getScrpHdDetailsFn = createServerFn({ method: "GET" })
  .inputValidator((raw: unknown) => DetailsSchema.parse(raw))
  .handler(async ({ data }): Promise<ScrpHdDetailsResult> => {
    const { fetchScrpHdDetails } = await import("./scrphd.server");
    return fetchScrpHdDetails({
      provider: data.provider,
      id: data.id,
      url: data.url,
      title: data.title,
      seasonLink: data.seasonLink,
    });
  });

export const getAdminScrpHdDashboardFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { getScrpHdConfig, SCRPHD_CATALOG_PROVIDERS } = await import("./scrphd.server");
    const config = await getScrpHdConfig({ bypassCache: true });
    return {
      config,
      providers: SCRPHD_CATALOG_PROVIDERS,
    };
  });

export const updateAdminScrpHdConfigFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((raw: unknown) => AdminUpdateConfigSchema.parse(raw))
  .handler(async ({ context, data }): Promise<ScrpHdProviderConfig> => {
    const { logAdminAction, requireAdminAccess } = await import("./admin-auth.server");
    const admin = await requireAdminAccess(context);
    const { updateScrpHdConfig } = await import("./scrphd.server");
    const updated = await updateScrpHdConfig({
      enabled: data.enabled,
      movieEnabled: data.movieEnabled,
      tvEnabled: data.tvEnabled,
      downloadsEnabled: data.downloadsEnabled,
      baseUrl: data.baseUrl,
      updatedBy: admin.userId,
    });
    await logAdminAction({
      actor: admin,
      action: "scrphd.config.update",
      targetType: "playback_provider_settings",
      targetId: "scrphd",
      metadata: {
        enabled: updated.enabled,
        movieEnabled: updated.movieEnabled,
        tvEnabled: updated.tvEnabled,
        downloadsEnabled: updated.downloadsEnabled,
        baseUrl: updated.baseUrl,
      },
    });
    return updated;
  });

export const testAdminScrpHdConnectionFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((raw: unknown) => AdminTestSchema.parse(raw ?? {}))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { testScrpHdConnection } = await import("./scrphd.server");
    return testScrpHdConnection({
      provider: data.provider,
      tmdbId: data.tmdbId,
      type: data.type,
      query: data.query,
    });
  });
