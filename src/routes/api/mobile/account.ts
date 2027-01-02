import { createFileRoute } from "@tanstack/react-router";
import { isVisiblePublicCatalogRecord } from "@/lib/catalog";
import { getRemainingPreviewSeconds, verifyActiveSubscription } from "@/lib/access.server";
import { FREE_PREVIEW_SECONDS, normaliseUgPhone } from "@/lib/subscription-rules";
import { resolveCachedCloudflareImageUrl } from "@/lib/cloudflare-images.server";
import {
  mobileJson,
  mobileOptions,
  resolveMobileBearerUser,
  verifyMobileDeviceHeader,
} from "@/lib/mobile-auth.server";
import {
  dismissPromoPopupServer,
  getUserPromoStatusServer,
  redeemPromoCodeServer,
} from "@/lib/promo.server";

import { buildStrictCorsHeaders } from "@/lib/http-security.server";
import {
  buildRateLimitedResponse,
  checkRateLimit,
  getClientIpAddress,
} from "@/lib/rate-limit.server";
import { parseContentPreference } from "@/lib/content-preference";
import { setUserContentPreference } from "@/lib/content-preference.server";
import { MobileAccountBodySchema, parseStrictJsonBody } from "@/lib/validation.server";

export const Route = createFileRoute("/api/mobile/account")({
  server: {
    handlers: {
      OPTIONS: async ({ request }) => mobileOptions(request),

      /** GET /api/mobile/account -> Profile, verified subscription, promo status, watchlist, watch history, and payment history. */
      GET: async ({ request }) => {
        const authUser = await resolveMobileBearerUser(request);
        if (!authUser) {
          return mobileJson({ error: "Authentication required" }, 401, request);
        }
        const deviceDenied = await verifyMobileDeviceHeader(request, authUser.userId);
        if (deviceDenied) return deviceDenied;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        const [verification, promoSummary, profileRes, subsRes, paymentsRes, watchlistRes, historyRes] =
          await Promise.all([
            verifyActiveSubscription(supabaseAdmin, authUser.userId),
            getUserPromoStatusServer(authUser.userId).catch(() => null),
            supabaseAdmin
              .from("profiles")
              .select("*")
              .eq("id", authUser.userId)
              .maybeSingle(),
            supabaseAdmin
              .from("subscriptions")
              .select("*")
              .eq("user_id", authUser.userId)
              .order("expires_at", { ascending: false })
              .limit(10),
            supabaseAdmin
              .from("payments")
              .select("*, subscription_plans(name)")
              .eq("user_id", authUser.userId)
              .order("created_at", { ascending: false })
              .limit(30),
            supabaseAdmin
              .from("watchlist")
              .select(
                "id, movie_id, created_at, movies(id, slug, title, poster_url, backdrop_url, release_year, rating, yocinema_id)",
              )
              .eq("user_id", authUser.userId)
              .order("created_at", { ascending: false }),
            supabaseAdmin
              .from("watch_history")
              .select(
                "id, movie_id, episode_id, position_seconds, duration_seconds, updated_at, movies(id, slug, title, poster_url, backdrop_url, yocinema_id), episodes(id, season_number, episode_number, title, thumbnail_url, series(id, slug, title, poster_url, backdrop_url, yocinema_id))",
              )
              .eq("user_id", authUser.userId)
              .order("updated_at", { ascending: false })
              .limit(30),
          ]);

        const previewRemaining = verification.hasUnlimitedAccess
          ? null
          : await getRemainingPreviewSeconds(supabaseAdmin, authUser.userId);

        const watchlist = (watchlistRes.data ?? [])
          .filter((row: Record<string, unknown>) => {
            const m = row["movies"] as Record<string, unknown> | null;
            return Boolean(m && isVisiblePublicCatalogRecord(m));
          })
          .map((row: Record<string, unknown>) => {
            const m = row["movies"] as Record<string, unknown> | null;
            return {
              id: row["id"],
              movie_id: row["movie_id"],
              created_at: row["created_at"],
              movie: m
                ? {
                    ...m,
                    rating: Number(m["rating"] ?? 0),
                    poster_url: resolveCachedCloudflareImageUrl(
                      String(m["poster_url"] ?? ""),
                      request,
                      "poster",
                    ),
                    backdrop_url: resolveCachedCloudflareImageUrl(
                      String(m["backdrop_url"] ?? m["poster_url"] ?? ""),
                      request,
                      "banner",
                    ),
                  }
                : null,
            };
          });

        const watchHistory = (historyRes.data ?? [])
          .filter((row: Record<string, unknown>) => {
            const m = row["movies"] as Record<string, unknown> | null;
            if (m) return isVisiblePublicCatalogRecord(m);
            const ep = row["episodes"] as Record<string, unknown> | null;
            const epSeries = ep ? (ep["series"] as Record<string, unknown> | null) : null;
            return Boolean(epSeries && isVisiblePublicCatalogRecord(epSeries));
          })
          .map((row: Record<string, unknown>) => {
            const m = row["movies"] as Record<string, unknown> | null;
            const ep = row["episodes"] as Record<string, unknown> | null;
            const epSeries = ep ? (ep["series"] as Record<string, unknown> | null) : null;
            return {
              id: row["id"],
              movie_id: row["movie_id"],
              episode_id: row["episode_id"],
              progress_seconds: Number(row["position_seconds"] ?? 0),
              duration_seconds: Number(row["duration_seconds"] ?? 0),
              updated_at: row["updated_at"],
              title: m
              ? String(m["title"] ?? "")
              : epSeries
                ? String(epSeries["title"] ?? "")
                : String(ep?.["title"] ?? ""),
            subtitle: ep
              ? `S${ep["season_number"]} · E${ep["episode_number"]}${ep["title"] ? ` · ${ep["title"]}` : ""}`
              : null,
            slug: m ? String(m["slug"] ?? "") : epSeries ? String(epSeries["slug"] ?? "") : "",
            poster_url: resolveCachedCloudflareImageUrl(
              String(
                m?.["poster_url"] ??
                  ep?.["thumbnail_url"] ??
                  epSeries?.["poster_url"] ??
                  "",
              ),
              request,
              "poster",
            ),
            backdrop_url: resolveCachedCloudflareImageUrl(
              String(
                m?.["backdrop_url"] ??
                  ep?.["thumbnail_url"] ??
                  epSeries?.["backdrop_url"] ??
                  m?.["poster_url"] ??
                  "",
              ),
              request,
              "banner",
            ),
          };
        });

        const payments = (paymentsRes.data ?? []).map((p: Record<string, unknown>) => {
          const sp = p["subscription_plans"] as { name?: string } | null;
          return {
            id: p["id"],
            amount_ugx: Number(p["amount_ugx"] ?? 0),
            phone: String(p["phone"] ?? ""),
            reference: String(p["reference"] ?? ""),
            status: String(p["status"] ?? "pending"),
            plan_name: sp?.name ?? "Plan",
            created_at: String(p["created_at"] ?? ""),
          };
        });

        const activeSub =
          (subsRes.data ?? []).find((s) => s.id === verification.subscriptionId) ??
          (subsRes.data ?? [])[0] ??
          null;

        const accountState =
          promoSummary?.accountState ??
          (verification.accessType === "paid"
            ? "active_paid"
            : verification.accessType === "promotional"
              ? "promotional_active"
              : verification.reason === "promo-expired"
                ? "promo_expired"
                : verification.reason === "expired"
                  ? "paid_expired"
                  : "free");

        return mobileJson(
          {
            profile: {
              id: authUser.userId,
              email: profileRes.data?.email || authUser.email || "",
              full_name: profileRes.data?.full_name ?? "",
              phone: profileRes.data?.phone ?? "",
              avatar_url: profileRes.data?.avatar_url
                ? resolveCachedCloudflareImageUrl(profileRes.data.avatar_url, request, "avatar")
                : null,
              content_preference: parseContentPreference(
                (profileRes.data as { content_preference?: unknown } | null)?.content_preference,
              ),
            },
            subscription: {
              hasUnlimitedAccess: verification.hasUnlimitedAccess,
              reason: verification.reason,
              accessType: verification.accessType ?? "none",
              accountState,
              planName: verification.planName ?? activeSub?.plan_name ?? null,
              promoCode: verification.promoCode ?? promoSummary?.promotionalAccess?.promoCode ?? null,
              expiresAt: verification.expiresAt ?? activeSub?.expires_at ?? null,
              cancelledAt: activeSub?.cancelled_at ?? null,
              previewRemaining,
              previewLimitSeconds: FREE_PREVIEW_SECONDS,
            },
            promo: promoSummary
              ? {
                  accountState: promoSummary.accountState,
                  shouldShowWelcomePopup: promoSummary.shouldShowWelcomePopup,
                  onboardingStatus: promoSummary.onboardingStatus,
                  promotionalAccess: promoSummary.promotionalAccess,
                  activeDiscountPromo: promoSummary.activeDiscountPromo,
                  redemptionHistory: promoSummary.redemptionHistory,
                }
              : {
                  accountState,
                  shouldShowWelcomePopup: false,
                  onboardingStatus: "none",
                  promotionalAccess: null,
                  activeDiscountPromo: null,
                  redemptionHistory: [],
                },
            watchlist,
            watchHistory,
            payments,
          },
          200,
          request,
        );
      },

      /** POST /api/mobile/account -> Update profile, toggle My List, save progress, redeem promo code, or dismiss welcome popup. */
      POST: async ({ request }) => {
        const authUser = await resolveMobileBearerUser(request);
        if (!authUser) {
          return mobileJson({ error: "Authentication required" }, 401, request);
        }
        const deviceDenied = await verifyMobileDeviceHeader(request, authUser.userId);
        if (deviceDenied) return deviceDenied;

        const parsed = await parseStrictJsonBody(request, MobileAccountBodySchema);
        if (!parsed.ok) return parsed.response;
        const body = parsed.data;

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        if (body.action === "update-profile") {
          const fullName = body.fullName ?? "";
          const rawPhone = (body.phone ?? "").trim();
          const phone = rawPhone ? (normaliseUgPhone(rawPhone) ?? rawPhone) : "";
          if (phone) {
            const { data: existingPhoneRows } = await supabaseAdmin
              .from("profiles")
              .select("id")
              .eq("phone", phone)
              .neq("id", authUser.userId)
              .limit(1);
            if (Array.isArray(existingPhoneRows) && existingPhoneRows.length > 0) {
              return mobileJson(
                { error: "This phone number is already linked to another account." },
                409,
                request,
              );
            }
          }
          const { error } = await supabaseAdmin
            .from("profiles")
            .update({ full_name: fullName, phone })
            .eq("id", authUser.userId);
          if (error) {
            if (error.code === "23505") {
              return mobileJson(
                { error: "This phone number is already linked to another account." },
                409,
                request,
              );
            }
            return mobileJson({ error: "Could not update profile. Please try again." }, 400, request);
          }
          return mobileJson({ ok: true, full_name: fullName, phone }, 200, request);
        }

        if (body.action === "toggle-watchlist") {
          const { toggleWatchlistForUser } = await import("@/lib/watchlist.server");
          const result = await toggleWatchlistForUser(supabaseAdmin, authUser.userId, {
            movieId: body.movieId,
          });
          if (!result.ok) {
            return mobileJson({ error: result.error }, 400, request);
          }
          return mobileJson({ ok: true, inWatchlist: result.inWatchlist }, 200, request);
        }

        if (body.action === "save-progress") {
          const progress = Math.max(0, Math.floor(body.progressSeconds ?? 0));
          const duration = Math.max(0, Math.floor(body.durationSeconds ?? 0));
          const isFinished = duration > 0 && progress >= duration * 0.95;
          if (progress < 60 && !isFinished) {
            return mobileJson({ ok: true, skipped: true }, 200, request);
          }
          const now = new Date().toISOString();

          const base = supabaseAdmin
            .from("watch_history")
            .select("id")
            .eq("user_id", authUser.userId);
          const { data: existing } = await (
            body.movieId
              ? base.eq("movie_id", body.movieId)
              : base.eq("episode_id", body.episodeId!)
          ).maybeSingle();

          if (existing) {
            await supabaseAdmin
              .from("watch_history")
              .update({
                position_seconds: progress,
                duration_seconds: duration,
                updated_at: now,
              })
              .eq("id", existing.id)
              .eq("user_id", authUser.userId);
          } else {
            await supabaseAdmin.from("watch_history").insert({
              user_id: authUser.userId,
              movie_id: body.movieId ?? null,
              episode_id: body.episodeId ?? null,
              position_seconds: progress,
              duration_seconds: duration,
              updated_at: now,
            });
          }
          return mobileJson({ ok: true }, 200, request);
        }

        if (body.action === "redeem-promo") {
          const clientIp = getClientIpAddress(request);
          const rl = await checkRateLimit("promo_redeem", `${clientIp}:${authUser.userId}`);
          if (!rl.allowed) {
            return buildRateLimitedResponse(
              rl,
              buildStrictCorsHeaders(request, ["GET", "POST", "OPTIONS"]),
              "Too many promo code attempts. Please wait before trying again.",
            );
          }
          const result = await redeemPromoCodeServer({
            userId: authUser.userId,
            rawCode: body.code,
            userEmail: authUser.email ?? null,
          });
          return mobileJson(
            {
              ok: result.ok,
              message: result.message,
              outcome: result.outcome,
              promoCode: result.redemption?.promoCode ?? null,
              benefitType: result.redemption?.benefitType ?? null,
              accessDurationDays: result.redemption?.accessDurationDays ?? null,
              accessExpiresAt: result.redemption?.accessExpiresAt ?? null,
              discountPercentage: result.redemption?.discountPercentage ?? null,
              error: result.ok ? null : result.message,
            },
            result.ok ? 200 : 400,
            request,
          );
        }

        if (body.action === "dismiss-promo-popup") {
          await dismissPromoPopupServer(authUser.userId).catch(() => {});
          return mobileJson({ ok: true }, 200, request);
        }

        if (body.action === "set-content-preference") {
          try {
            const saved = await setUserContentPreference(authUser.userId, body.contentPreference);
            return mobileJson(
              { ok: true, contentPreference: saved.preference, updatedAt: saved.updatedAt },
              200,
              request,
            );
          } catch (err) {
            const msg =
              err instanceof Error ? err.message : "Could not save catalogue preference.";
            return mobileJson({ ok: false, error: msg }, 400, request);
          }
        }

        return mobileJson({ error: "Unsupported account action" }, 400, request);
      },
    },
  },
});
