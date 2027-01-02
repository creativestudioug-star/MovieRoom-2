// Server-side RBAC, MFA-enforced, and audit-logged server functions for all Admin Console views & mutations.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { TablesUpdate } from "@/integrations/supabase/types";

import {
  aggregateOverviewStats,
  buildPaginatedResult,
  normalizePagination,
  sanitizePostgrestSearch,
} from "./admin-pagination";

const SAFE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VerifyAdminInput = z
  .object({
    fresh: z.boolean().optional(),
  })
  .optional();

export const verifyAdminSessionFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof VerifyAdminInput>) => VerifyAdminInput.parse(data))
  .handler(async ({ context, data }) => {
    const { inspectAdminSession } = await import("./admin-auth.server");
    return inspectAdminSession(context, { bypassCache: data?.fresh === true });
  });

/**
 * Fetches rows in bounded 1,000-row range pages so server-side aggregates never silently
 * truncate at PostgREST's default 1,000-row cap while keeping memory usage strictly bounded.
 */
async function fetchProjectedRowsBatched<T>(
  queryFactory: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
  maxRows = 25_000,
): Promise<T[]> {
  const PAGE = 1000;
  const out: T[] = [];
  for (let offset = 0; offset < maxRows; offset += PAGE) {
    const { data, error } = await queryFactory(offset, offset + PAGE - 1);
    if (error || !Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < PAGE) break;
  }
  return out;
}

export const getAdminOverviewFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { adminStatsCache } = await import("./cache.server");

    return adminStatsCache.getOrLoad(
      "overview:v2",
      async () => {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { getContentPreferenceStats } = await import("./content-preference.server");
        const nowMs = Date.now();
        const fourteenDaysAgoIso = new Date(nowMs - 14 * 86_400_000).toISOString();

        const [
          usersCountRes,
          recentSignups,
          subs,
          confirmedPayments,
          topMoviesRes,
          auditRes,
          cataloguePreferences,
        ] = await Promise.all([
          supabaseAdmin.from("profiles").select("id", { count: "exact", head: true }),
          fetchProjectedRowsBatched<{ created_at: string | null }>((from, to) =>
            supabaseAdmin
              .from("profiles")
              .select("created_at")
              .gte("created_at", fourteenDaysAgoIso)
              .order("created_at", { ascending: false })
              .range(from, to),
          ),
          fetchProjectedRowsBatched<{ user_id: string; expires_at: string }>((from, to) =>
            supabaseAdmin
              .from("subscriptions")
              .select("user_id, expires_at")
              .range(from, to),
          ),
          fetchProjectedRowsBatched<{ amount_ugx: number | null; created_at: string | null }>(
            (from, to) =>
              supabaseAdmin
                .from("payments")
                .select("amount_ugx, created_at")
                .in("status", ["successful", "completed"])
                .range(from, to),
          ),
          supabaseAdmin
            .from("movies")
            .select("id, title, view_count")
            .order("view_count", { ascending: false })
            .limit(8),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (supabaseAdmin as any)
            .from("admin_audit_logs")
            .select("id, actor_email, action, target_type, target_id, aal, created_at")
            .order("created_at", { ascending: false })
            .limit(12),
          getContentPreferenceStats().catch(() => ({
            translatedUsers: 0,
            nonTranslatedUsers: 0,
            usersWithPreference: 0,
          })),
        ]);

        const summary = aggregateOverviewStats({
          subscriptions: subs,
          confirmedPayments,
          recentSignupTimestamps: recentSignups,
          nowMs,
          windowDays: 14,
        });

        return {
          users: usersCountRes.count ?? 0,
          active: summary.active,
          expired: summary.expired,
          revenue: summary.revenue,
          cataloguePreferences,
          days: summary.days,
          top: topMoviesRes.data ?? [],
          recentAuditLogs: (auditRes?.data ?? []) as Array<{
            id: string;
            actor_email: string;
            action: string;
            target_type: string;
            target_id: string;
            aal: string;
            created_at: string;
          }>,
        };
      },
      { ttlMs: 20_000, staleTtlMs: 40_000, allowDistributed: false },
    );
  });

const AdminUsersQueryInput = z
  .object({
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(5).max(100).optional(),
    search: z.string().max(120).optional(),
    role: z.enum(["all", "admin", "user"]).optional(),
    subscriptionStatus: z.enum(["all", "active"]).optional(),
  })
  .optional();

export const getAdminUsersFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminUsersQueryInput>) => AdminUsersQueryInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { page, pageSize, from, to } = normalizePagination(data?.page, data?.pageSize, {
      defaultPageSize: 25,
      maxPageSize: 100,
    });
    const search = sanitizePostgrestSearch(data?.search);
    const roleFilter = data?.role ?? "all";
    const subFilter = data?.subscriptionStatus ?? "all";

    let restrictUserIds: string[] | null = null;
    if (roleFilter === "admin") {
      const { data: adminRoles } = await supabaseAdmin
        .from("user_roles")
        .select("user_id")
        .eq("role", "admin");
      restrictUserIds = [...new Set((adminRoles ?? []).map((r) => r.user_id))];
      if (restrictUserIds.length === 0) {
        return {
          profiles: [],
          roles: [],
          subs: [],
          ...buildPaginatedResult([], 0, page, pageSize),
        };
      }
    }

    if (subFilter === "active") {
      const nowIso = new Date().toISOString();
      const activeSubs = await fetchProjectedRowsBatched<{ user_id: string }>((f, t) =>
        supabaseAdmin
          .from("subscriptions")
          .select("user_id")
          .gt("expires_at", nowIso)
          .range(f, t),
      );
      const activeSet = new Set(activeSubs.map((s) => s.user_id));
      restrictUserIds = restrictUserIds
        ? restrictUserIds.filter((id) => activeSet.has(id))
        : [...activeSet];
      if (restrictUserIds.length === 0) {
        return {
          profiles: [],
          roles: [],
          subs: [],
          ...buildPaginatedResult([], 0, page, pageSize),
        };
      }
    }

    let query = supabaseAdmin
      .from("profiles")
      .select("id, full_name, email, phone, created_at", { count: "exact" })
      .order("created_at", { ascending: false });

    if (search) {
      const pat = `%${search}%`;
      query = query.or(`full_name.ilike.${pat},email.ilike.${pat},phone.ilike.${pat}`);
    }
    if (restrictUserIds) {
      query = query.in("id", restrictUserIds.slice(0, 1000));
    }

    const profilesRes = await query.range(from, to);
    if (profilesRes.error) throw new Error(profilesRes.error.message);

    const pageProfiles = profilesRes.data ?? [];
    const pageUserIds = pageProfiles.map((p) => p.id);

    const [rolesRes, subsRes] =
      pageUserIds.length > 0
        ? await Promise.all([
            supabaseAdmin
              .from("user_roles")
              .select("user_id, role")
              .in("user_id", pageUserIds),
            supabaseAdmin
              .from("subscriptions")
              .select("user_id, expires_at, subscription_plans(name)")
              .in("user_id", pageUserIds)
              .order("expires_at", { ascending: false }),
          ])
        : [{ data: [] }, { data: [] }];

    const pagination = buildPaginatedResult(
      pageProfiles,
      profilesRes.count ?? pageProfiles.length,
      page,
      pageSize,
    );

    return {
      profiles: pageProfiles,
      roles: rolesRes.data ?? [],
      subs: subsRes.data ?? [],
      total: pagination.total,
      page: pagination.page,
      pageSize: pagination.pageSize,
      totalPages: pagination.totalPages,
      hasNextPage: pagination.hasNextPage,
      hasPrevPage: pagination.hasPrevPage,
    };
  });

const AdminExportUserContactsInput = z
  .object({
    search: z.string().max(120).optional(),
    role: z.enum(["all", "admin", "user"]).optional(),
    subscriptionStatus: z.enum(["all", "active"]).optional(),
  })
  .optional();

export const exportAdminUserContactsFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminExportUserContactsInput>) =>
    AdminExportUserContactsInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { buildUserContactsCsv, buildUserContactsFilename } = await import("./csv-export");

    const search = sanitizePostgrestSearch(data?.search);
    const roleFilter = data?.role ?? "all";
    const subFilter = data?.subscriptionStatus ?? "all";

    let restrictUserIds: string[] | null = null;
    if (roleFilter === "admin") {
      const { data: adminRoles } = await supabaseAdmin
        .from("user_roles")
        .select("user_id")
        .eq("role", "admin");
      restrictUserIds = [...new Set((adminRoles ?? []).map((r) => r.user_id))];
    }

    if (subFilter === "active") {
      const nowIso = new Date().toISOString();
      const activeSubs = await fetchProjectedRowsBatched<{ user_id: string }>((f, t) =>
        supabaseAdmin
          .from("subscriptions")
          .select("user_id")
          .gt("expires_at", nowIso)
          .range(f, t),
      );
      const activeSet = new Set(activeSubs.map((s) => s.user_id));
      restrictUserIds = restrictUserIds
        ? restrictUserIds.filter((id) => activeSet.has(id))
        : [...activeSet];
    }

    let contacts: Array<{ full_name: string | null; phone: string | null }> = [];
    const pat = search ? `%${search}%` : null;

    if (restrictUserIds !== null) {
      if (restrictUserIds.length > 0) {
        const CHUNK_SIZE = 500;
        const cappedIds = restrictUserIds.slice(0, 25_000);
        for (let i = 0; i < cappedIds.length; i += CHUNK_SIZE) {
          const chunk = cappedIds.slice(i, i + CHUNK_SIZE);
          let query = supabaseAdmin
            .from("profiles")
            .select("full_name, phone")
            .in("id", chunk)
            .order("created_at", { ascending: false });
          if (pat) {
            query = query.or(`full_name.ilike.${pat},email.ilike.${pat},phone.ilike.${pat}`);
          }
          const res = await query;
          if (res.error) throw new Error(res.error.message);
          if (res.data) contacts.push(...res.data);
        }
      }
    } else {
      contacts = await fetchProjectedRowsBatched<{ full_name: string | null; phone: string | null }>(
        (f, t) => {
          let query = supabaseAdmin
            .from("profiles")
            .select("full_name, phone")
            .order("created_at", { ascending: false });
          if (pat) {
            query = query.or(`full_name.ilike.${pat},email.ilike.${pat},phone.ilike.${pat}`);
          }
          return query.range(f, t);
        },
        25_000,
      );
    }

    const withPhoneCount = contacts.filter((c) => Boolean(c.phone && c.phone.trim())).length;
    const csv = buildUserContactsCsv(contacts);
    const filename = buildUserContactsFilename({
      role: roleFilter,
      subscriptionStatus: subFilter,
    });

    await logAdminAction({
      actor,
      action: "admin.users.export_contacts",
      targetType: "profiles",
      metadata: {
        count: contacts.length,
        withPhoneCount,
        role: roleFilter,
        subscriptionStatus: subFilter,
        hasSearch: Boolean(search),
      },
    });

    return {
      csv,
      filename,
      count: contacts.length,
      withPhoneCount,
    };
  });

const AdminSubscriptionsQueryInput = z
  .object({
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(5).max(100).optional(),
    status: z.enum(["all", "active", "expired"]).optional(),
    search: z.string().max(120).optional(),
  })
  .optional();

export const getAdminSubscriptionsFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminSubscriptionsQueryInput>) =>
    AdminSubscriptionsQueryInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { page, pageSize, from, to } = normalizePagination(data?.page, data?.pageSize, {
      defaultPageSize: 25,
      maxPageSize: 100,
    });
    const statusFilter = data?.status ?? "all";
    const search = sanitizePostgrestSearch(data?.search);
    const nowIso = new Date().toISOString();

    let matchingUserIds: string[] | null = null;
    if (search) {
      const pat = `%${search}%`;
      const { data: matchedProfiles } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .or(`full_name.ilike.${pat},email.ilike.${pat},phone.ilike.${pat}`)
        .limit(500);
      matchingUserIds = (matchedProfiles ?? []).map((p) => p.id);
      if (matchingUserIds.length === 0) {
        return buildPaginatedResult([], 0, page, pageSize);
      }
    }

    let query = supabaseAdmin
      .from("subscriptions")
      .select("id, user_id, plan_id, starts_at, expires_at, created_at, cancelled_at", {
        count: "exact",
      })
      .order("expires_at", { ascending: false });

    if (statusFilter === "active") {
      query = query.gt("expires_at", nowIso);
    } else if (statusFilter === "expired") {
      query = query.lte("expires_at", nowIso);
    }
    if (matchingUserIds) {
      query = query.in("user_id", matchingUserIds);
    }

    const { data: rawRows, count, error } = await query.range(from, to);
    if (error) throw new Error(error.message);

    const subRows = rawRows ?? [];
    const userIds = Array.from(
      new Set(
        subRows
          .map((r) => r.user_id)
          .filter((id): id is string => typeof id === "string" && SAFE_UUID_RE.test(id)),
      ),
    );
    const planIds = Array.from(
      new Set(
        subRows
          .map((r) => r.plan_id)
          .filter((id): id is string => typeof id === "string" && SAFE_UUID_RE.test(id)),
      ),
    );

    const [profilesRes, plansRes] = await Promise.all([
      userIds.length > 0
        ? supabaseAdmin.from("profiles").select("id, full_name, email").in("id", userIds)
        : Promise.resolve({ data: [] as Array<{ id: string; full_name: string; email: string }> }),
      planIds.length > 0
        ? supabaseAdmin.from("subscription_plans").select("id, name, price_ugx").in("id", planIds)
        : Promise.resolve({ data: [] as Array<{ id: string; name: string; price_ugx: number }> }),
    ]);

    const profileById = new Map(
      (profilesRes.data ?? []).map((p) => [p.id, { full_name: p.full_name, email: p.email }]),
    );
    const planById = new Map(
      (plansRes.data ?? []).map((pl) => [pl.id, { name: pl.name, price_ugx: pl.price_ugx }]),
    );

    const rows = subRows.map((r) => ({
      ...r,
      profiles: profileById.get(r.user_id) ?? null,
      subscription_plans: planById.get(r.plan_id) ?? null,
    }));

    return buildPaginatedResult(rows, count ?? rows.length, page, pageSize);
  });

const SetUserRoleInput = z.object({
  targetUserId: z.string().uuid("Valid target user ID is required"),
  makeAdmin: z.boolean(),
});

export const setUserAdminRoleFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof SetUserRoleInput>) => SetUserRoleInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction, invalidateAdminAuthCache } =
      await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    if (!data.makeAdmin && data.targetUserId === actor.userId) {
      throw new Error("You cannot remove your own admin privileges.");
    }

    if (data.makeAdmin) {
      const { error } = await supabaseAdmin
        .from("user_roles")
        .upsert(
          { user_id: data.targetUserId, role: "admin" },
          { onConflict: "user_id,role" },
        );
      if (error) throw new Error(error.message);
    } else {
      const { data: allAdmins } = await supabaseAdmin
        .from("user_roles")
        .select("user_id")
        .eq("role", "admin");
      const distinctAdmins = new Set((allAdmins ?? []).map((r) => r.user_id));
      if (distinctAdmins.size <= 1 && distinctAdmins.has(data.targetUserId)) {
        throw new Error("Cannot remove admin role from the last remaining administrator.");
      }
      const { error } = await supabaseAdmin
        .from("user_roles")
        .delete()
        .eq("user_id", data.targetUserId)
        .eq("role", "admin");
      if (error) throw new Error(error.message);
    }

    invalidateAdminAuthCache(data.targetUserId);

    await logAdminAction({
      actor,
      action: data.makeAdmin ? "admin.user.promote_admin" : "admin.user.revoke_admin",
      targetType: "user",
      targetId: data.targetUserId,
      metadata: { makeAdmin: data.makeAdmin },
    });

    return { ok: true };
  });

const AdminPaymentsQueryInput = z
  .object({
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(5).max(100).optional(),
    status: z.enum(["all", "successful", "completed", "pending", "failed"]).optional(),
    search: z.string().max(120).optional(),
  })
  .optional();

export const getAdminPaymentsFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminPaymentsQueryInput>) =>
    AdminPaymentsQueryInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { adminStatsCache } = await import("./cache.server");

    const { page, pageSize, from, to } = normalizePagination(data?.page, data?.pageSize, {
      defaultPageSize: 25,
      maxPageSize: 100,
    });
    const statusFilter = data?.status ?? "all";
    const search = sanitizePostgrestSearch(data?.search);

    let query = supabaseAdmin
      .from("payments")
      .select(
        "id, created_at, amount_ugx, phone, reference, provider_reference, provider_uuid, status, failure_reason, user_id, plan_id",
        { count: "exact" },
      )
      .order("created_at", { ascending: false });

    if (statusFilter === "successful") {
      query = query.in("status", ["successful", "completed"]);
    } else if (statusFilter !== "all") {
      query = query.eq("status", statusFilter);
    }

    if (search) {
      const pat = `%${search}%`;
      const { data: matchedProfiles } = await supabaseAdmin
        .from("profiles")
        .select("id")
        .or(`email.ilike.${pat},full_name.ilike.${pat},phone.ilike.${pat}`)
        .limit(50);
      const matchedUserIds = (matchedProfiles ?? [])
        .map((p) => p.id)
        .filter((id): id is string => typeof id === "string" && SAFE_UUID_RE.test(id));
      const orParts = [
        `reference.ilike.${pat}`,
        `provider_reference.ilike.${pat}`,
        `provider_uuid.ilike.${pat}`,
        `phone.ilike.${pat}`,
      ];
      if (matchedUserIds.length > 0) {
        orParts.push(`user_id.in.(${matchedUserIds.join(",")})`);
      }
      query = query.or(orParts.join(","));
    }

    const [pageRes, confirmedRevenueUgx] = await Promise.all([
      query.range(from, to),
      adminStatsCache.getOrLoad(
        "payments:confirmed-total:v1",
        async () => {
          const confirmed = await fetchProjectedRowsBatched<{ amount_ugx: number | null }>(
            (f, t) =>
              supabaseAdmin
                .from("payments")
                .select("amount_ugx")
                .in("status", ["successful", "completed"])
                .range(f, t),
          );
          return confirmed.reduce((sum, row) => sum + Number(row.amount_ugx ?? 0), 0);
        },
        { ttlMs: 20_000, staleTtlMs: 40_000, allowDistributed: false },
      ),
    ]);

    if (pageRes.error) throw new Error(pageRes.error.message);

    const rawRows = pageRes.data ?? [];
    const paymentIds = rawRows.map((r) => r.id);
    const userIds = Array.from(
      new Set(
        rawRows
          .map((r) => r.user_id)
          .filter((id): id is string => typeof id === "string" && SAFE_UUID_RE.test(id)),
      ),
    );
    const planIds = Array.from(
      new Set(
        rawRows
          .map((r) => r.plan_id)
          .filter((id): id is string => typeof id === "string" && SAFE_UUID_RE.test(id)),
      ),
    );

    const [linkedSubsRes, profilesRes, plansRes] = await Promise.all([
      paymentIds.length > 0
        ? supabaseAdmin.from("subscriptions").select("payment_id").in("payment_id", paymentIds)
        : Promise.resolve({ data: [] as Array<{ payment_id: string | null }> }),
      userIds.length > 0
        ? supabaseAdmin.from("profiles").select("id, full_name, email").in("id", userIds)
        : Promise.resolve({ data: [] as Array<{ id: string; full_name: string; email: string }> }),
      planIds.length > 0
        ? supabaseAdmin
            .from("subscription_plans")
            .select("id, name, duration_days")
            .in("id", planIds)
        : Promise.resolve({
            data: [] as Array<{ id: string; name: string; duration_days: number }>,
          }),
    ]);

    const linkedPaymentIds = new Set<string>();
    for (const s of linkedSubsRes.data ?? []) {
      if (s.payment_id) linkedPaymentIds.add(s.payment_id);
    }
    const profileById = new Map(
      (profilesRes.data ?? []).map((p) => [p.id, { full_name: p.full_name, email: p.email }]),
    );
    const planById = new Map(
      (plansRes.data ?? []).map((pl) => [
        pl.id,
        { name: pl.name, duration_days: pl.duration_days },
      ]),
    );

    const rows = rawRows.map((r) => ({
      ...r,
      profiles: profileById.get(r.user_id) ?? null,
      subscription_plans: planById.get(r.plan_id) ?? null,
      hasSubscription: linkedPaymentIds.has(r.id),
    }));
    const paged = buildPaginatedResult(rows, pageRes.count ?? rows.length, page, pageSize);

    return {
      ...paged,
      confirmedRevenueUgx,
    };
  });

const AdminReconcilePaymentsInput = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
    lookbackDays: z.number().int().min(1).max(180).optional(),
  })
  .optional();

export const adminReconcilePaymentsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminReconcilePaymentsInput>) =>
    AdminReconcilePaymentsInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { reconcilePayments } = await import("./payment-settle.server");

    const result = await reconcilePayments({
      limit: data?.limit ?? 50,
      lookbackDays: data?.lookbackDays ?? 30,
    });

    await logAdminAction({
      actor,
      action: "admin.payments.reconcile",
      targetType: "payment",
      metadata: {
        checkedPending: result.checkedPending,
        settledSuccessful: result.settledSuccessful,
        markedFailed: result.markedFailed,
        stillPending: result.stillPending,
        subscriptionsActivated: result.subscriptionsActivated,
        subscriptionsRepaired: result.subscriptionsRepaired,
        failedChecks: result.errors,
        marzpayConfigured: result.marzpayConfigured,
      },
    });

    return result;
  });

const AdminVerifyPaymentInput = z.object({
  paymentId: z.string().uuid("Valid payment ID is required"),
});

export const adminVerifyPaymentFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminVerifyPaymentInput>) =>
    AdminVerifyPaymentInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { settlePaymentDetailed } = await import("./payment-settle.server");

    const result = await settlePaymentDetailed(data.paymentId, { forceRecheckFailed: true });

    await logAdminAction({
      actor,
      action: "admin.payment.verify",
      targetType: "payment",
      targetId: data.paymentId,
      metadata: {
        previousStatus: result.previousStatus,
        status: result.status,
        subscriptionActivated: result.subscriptionActivated,
        subscriptionRepaired: result.subscriptionRepaired,
      },
    });

    return result;
  });

const AdminApprovePaymentInput = z.object({
  paymentId: z.string().uuid("Valid payment ID is required"),
  note: z.string().trim().max(300).optional(),
});

export const adminApprovePaymentFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminApprovePaymentInput>) =>
    AdminApprovePaymentInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { manuallyApprovePayment } = await import("./payment-settle.server");

    const result = await manuallyApprovePayment(data.paymentId, {
      approvedByUserId: actor.userId,
      approvedByEmail: actor.email,
      note: data.note,
    });

    await logAdminAction({
      actor,
      action: "admin.payment.manual_approve",
      targetType: "payment",
      targetId: data.paymentId,
      metadata: {
        targetUserId: result.userId,
        previousStatus: result.previousStatus,
        subscriptionActivated: result.subscriptionActivated,
        subscriptionId: result.subscriptionId,
        note: data.note ?? null,
      },
    });

    return result;
  });

const AdminGrantSubscriptionInput = z.object({
  targetUserId: z.string().uuid("Valid target user ID is required"),
  planId: z.string().uuid("Valid subscription plan ID is required"),
  durationDays: z.number().int().min(1).max(3650).optional(),
  note: z.string().trim().max(300).optional(),
});

export const adminGrantSubscriptionFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminGrantSubscriptionInput>) =>
    AdminGrantSubscriptionInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { grantManualSubscription } = await import("./payment-settle.server");

    const result = await grantManualSubscription({
      targetUserId: data.targetUserId,
      planId: data.planId,
      durationDays: data.durationDays,
      note: data.note,
    });

    await logAdminAction({
      actor,
      action: "admin.subscription.manual_grant",
      targetType: "subscription",
      targetId: result.subscriptionId,
      metadata: {
        targetUserId: result.userId,
        planId: data.planId,
        planName: result.planName,
        durationDays: result.durationDays,
        expiresAt: result.expiresAt,
        note: data.note ?? null,
      },
    });

    return result;
  });

const AdminMoviesQueryInput = z
  .object({
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(5).max(100).optional(),
    search: z.string().max(120).optional(),
    status: z.enum(["all", "published", "draft", "featured"]).optional(),
  })
  .optional();

export const getAdminMoviesFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminMoviesQueryInput>) =>
    AdminMoviesQueryInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { page, pageSize, from, to } = normalizePagination(data?.page, data?.pageSize, {
      defaultPageSize: 25,
      maxPageSize: 100,
    });
    const search = sanitizePostgrestSearch(data?.search);
    const statusFilter = data?.status ?? "all";

    let query = supabaseAdmin
      .from("movies")
      .select(
        "id, title, slug, description, release_year, duration_minutes, age_rating, rating, cast_members, director, poster_url, backdrop_url, trailer_url, qualities, is_featured, published, view_count, created_at, movie_genres(genre_id), movie_categories(category_id)",
        { count: "exact" },
      )
      .order("created_at", { ascending: false });

    if (statusFilter === "published") query = query.eq("published", true);
    else if (statusFilter === "draft") query = query.eq("published", false);
    else if (statusFilter === "featured") query = query.eq("is_featured", true);

    if (search) {
      const pat = `%${search}%`;
      query = query.or(`title.ilike.${pat},slug.ilike.${pat},director.ilike.${pat}`);
    }

    const { data: movies, count, error } = await query.range(from, to);
    if (error) throw new Error(error.message);

    const pageMovies = movies ?? [];
    const movieIds = pageMovies.map((m) => m.id);
    const mediaByMovieId: Record<
      string,
      {
        video_path: string | null;
        video_url: string | null;
        bunny_video_id: string | null;
        bunny_status: string | null;
        bunny_encode_progress: number | null;
        bunny_duration_seconds: number | null;
        bunny_thumbnail_url: string | null;
        subtitle_url: string | null;
        subtitle_label: string | null;
        yocinema_movie_id: string | null;
      }
    > = {};

    if (movieIds.length > 0) {
      const { data: sources } = await supabaseAdmin
        .from("media_sources")
        .select(
          "movie_id, video_path, video_url, bunny_video_id, bunny_status, bunny_encode_progress, bunny_duration_seconds, bunny_thumbnail_url, subtitle_url, subtitle_label, yocinema_movie_id",
        )
        .in("movie_id", movieIds);
      for (const s of sources ?? []) {
        if (s.movie_id) {
          mediaByMovieId[s.movie_id] = {
            video_path: s.video_path,
            video_url: s.video_url,
            bunny_video_id: s.bunny_video_id,
            bunny_status: s.bunny_status,
            bunny_encode_progress: s.bunny_encode_progress,
            bunny_duration_seconds: s.bunny_duration_seconds,
            bunny_thumbnail_url: s.bunny_thumbnail_url,
            subtitle_url: s.subtitle_url,
            subtitle_label: s.subtitle_label,
            yocinema_movie_id: s.yocinema_movie_id,
          };
        }
      }
    }

    const items = pageMovies.map((m) => {
      const mGenres = (m as unknown as { movie_genres?: Array<{ genre_id: string }> }).movie_genres ?? [];
      const mCats =
        (m as unknown as { movie_categories?: Array<{ category_id: string }> }).movie_categories ??
        [];
      return {
        id: m.id,
        title: m.title,
        slug: m.slug,
        description: m.description ?? "",
        release_year: m.release_year,
        duration_minutes: m.duration_minutes,
        age_rating: m.age_rating,
        rating: m.rating,
        cast_members: m.cast_members ?? [],
        director: m.director ?? "",
        poster_url: m.poster_url ?? "",
        backdrop_url: m.backdrop_url ?? "",
        trailer_url: m.trailer_url ?? "",
        qualities: m.qualities ?? [],
        is_featured: Boolean(m.is_featured),
        published: Boolean(m.published),
        view_count: Number(m.view_count ?? 0),
        created_at: m.created_at,
        genreIds: mGenres.map((g) => g.genre_id),
        categoryIds: mCats.map((c) => c.category_id),
        mediaSource: mediaByMovieId[m.id] ?? null,
      };
    });

    return buildPaginatedResult(items, count ?? items.length, page, pageSize);
  });

const AdminSeriesQueryInput = z
  .object({
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(5).max(100).optional(),
    search: z.string().max(120).optional(),
  })
  .optional();

export const getAdminSeriesFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminSeriesQueryInput>) =>
    AdminSeriesQueryInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { page, pageSize, from, to } = normalizePagination(data?.page, data?.pageSize, {
      defaultPageSize: 20,
      maxPageSize: 100,
    });
    const search = sanitizePostgrestSearch(data?.search);

    let query = supabaseAdmin
      .from("series")
      .select(
        "id, title, slug, description, release_year, age_rating, rating, genre, cast_members, poster_url, backdrop_url, trailer_url, is_featured, created_at",
        { count: "exact" },
      )
      .order("created_at", { ascending: false });

    if (search) {
      const pat = `%${search}%`;
      query = query.or(`title.ilike.${pat},slug.ilike.${pat},genre.ilike.${pat}`);
    }

    const { data: rows, count, error } = await query.range(from, to);
    if (error) throw new Error(error.message);

    const pageSeries = rows ?? [];
    const seriesIds = pageSeries.map((s) => s.id);
    const epCountBySeries = new Map<string, number>();

    if (seriesIds.length > 0) {
      const { data: epRows } = await supabaseAdmin
        .from("episodes")
        .select("series_id")
        .in("series_id", seriesIds);
      for (const ep of epRows ?? []) {
        if (ep.series_id) {
          epCountBySeries.set(ep.series_id, (epCountBySeries.get(ep.series_id) ?? 0) + 1);
        }
      }
    }

    const items = pageSeries.map((s) => ({
      ...s,
      episode_count: epCountBySeries.get(s.id) ?? 0,
    }));

    return buildPaginatedResult(items, count ?? items.length, page, pageSize);
  });

const AdminSeriesEpisodesInput = z.object({
  seriesId: z.string().uuid(),
});

export const getAdminSeriesEpisodesFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminSeriesEpisodesInput>) =>
    AdminSeriesEpisodesInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: episodes, error } = await supabaseAdmin
      .from("episodes")
      .select("id, series_id, season_number, episode_number, title, description, duration_minutes, thumbnail_url")
      .eq("series_id", data.seriesId)
      .order("season_number")
      .order("episode_number");
    if (error) throw new Error(error.message);

    const rows = episodes ?? [];
    const epIds = rows.map((e) => e.id);
    const mediaByEpId: Record<
      string,
      {
        video_path: string | null;
        video_url: string | null;
        bunny_video_id: string | null;
        bunny_status: string | null;
        bunny_encode_progress: number | null;
        bunny_duration_seconds: number | null;
        bunny_thumbnail_url: string | null;
      }
    > = {};

    if (epIds.length > 0) {
      const { data: sources } = await supabaseAdmin
        .from("media_sources")
        .select(
          "episode_id, video_path, video_url, bunny_video_id, bunny_status, bunny_encode_progress, bunny_duration_seconds, bunny_thumbnail_url",
        )
        .in("episode_id", epIds);
      for (const s of sources ?? []) {
        if (s.episode_id) {
          mediaByEpId[s.episode_id] = {
            video_path: s.video_path,
            video_url: s.video_url,
            bunny_video_id: s.bunny_video_id,
            bunny_status: s.bunny_status,
            bunny_encode_progress: s.bunny_encode_progress,
            bunny_duration_seconds: s.bunny_duration_seconds,
            bunny_thumbnail_url: s.bunny_thumbnail_url,
          };
        }
      }
    }

    return rows.map((e) => ({
      ...e,
      mediaSource: mediaByEpId[e.id] ?? null,
    }));
  });

export const getAdminPlansFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("subscription_plans")
      .select("*")
      .order("sort_order");
    if (error) throw new Error(error.message);
    return data ?? [];
  });

const SavePlanInput = z.object({
  id: z.string().uuid().optional(),
  code: z.string().min(1).max(60),
  name: z.string().min(1).max(120),
  price_ugx: z.number().int().min(0),
  duration_days: z.number().int().min(1).max(3650),
  description: z.string().max(1000).default(""),
  features: z.array(z.string().max(200)).default([]),
  is_recommended: z.boolean().default(false),
  active: z.boolean().default(true),
  sort_order: z.number().int().default(1),
});

export const saveAdminPlanFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof SavePlanInput>) => SavePlanInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { id, ...row } = data;

    const res = id
      ? await supabaseAdmin.from("subscription_plans").update(row).eq("id", id).select("id").single()
      : await supabaseAdmin.from("subscription_plans").insert(row).select("id").single();
    if (res.error) throw new Error(res.error.message);

    const { invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();

    await logAdminAction({
      actor,
      action: id ? "admin.plan.update" : "admin.plan.create",
      targetType: "subscription_plan",
      targetId: res.data.id,
      metadata: { code: row.code, name: row.name, price_ugx: row.price_ugx, active: row.active },
    });

    return { ok: true, id: res.data.id };
  });

const DeleteByIdInput = z.object({ id: z.string().uuid() });

export const deleteAdminPlanFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof DeleteByIdInput>) => DeleteByIdInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin.from("subscription_plans").delete().eq("id", data.id);
    if (error) throw new Error(error.message);

    const { invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();

    await logAdminAction({
      actor,
      action: "admin.plan.delete",
      targetType: "subscription_plan",
      targetId: data.id,
    });
    return { ok: true };
  });

const SaveTaxonomyInput = z.object({
  table: z.enum(["genres", "categories"]),
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(120),
});

export const saveAdminTaxonomyFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof SaveTaxonomyInput>) => SaveTaxonomyInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: inserted, error } = await supabaseAdmin
      .from(data.table)
      .insert({ name: data.name.trim(), slug: data.slug.trim() })
      .select("id")
      .single();
    if (error) throw new Error(error.message);

    await logAdminAction({
      actor,
      action: `admin.${data.table}.create`,
      targetType: data.table,
      targetId: inserted.id,
      metadata: { name: data.name.trim(), slug: data.slug.trim() },
    });
    return { ok: true, id: inserted.id };
  });

const DeleteTaxonomyInput = z.object({
  table: z.enum(["genres", "categories"]),
  id: z.string().uuid(),
});

export const deleteAdminTaxonomyFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof DeleteTaxonomyInput>) => DeleteTaxonomyInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin.from(data.table).delete().eq("id", data.id);
    if (error) throw new Error(error.message);

    await logAdminAction({
      actor,
      action: `admin.${data.table}.delete`,
      targetType: data.table,
      targetId: data.id,
    });
    return { ok: true };
  });

const RenameTaxonomyInput = z.object({
  table: z.enum(["genres", "categories"]),
  id: z.string().uuid(),
  name: z.string().min(1).max(120),
});

export const renameAdminTaxonomyFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof RenameTaxonomyInput>) => RenameTaxonomyInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { error } = await supabaseAdmin
      .from(data.table)
      .update({ name: data.name.trim() })
      .eq("id", data.id);
    if (error) throw new Error(error.message);

    await logAdminAction({
      actor,
      action: `admin.${data.table}.rename`,
      targetType: data.table,
      targetId: data.id,
      metadata: { name: data.name.trim() },
    });
    return { ok: true };
  });

const MediaSourcePatchSchema = z
  .object({
    bunny_duration_seconds: z.number().int().min(0).nullable().optional(),
    bunny_encode_progress: z.number().int().min(0).max(100).nullable().optional(),
    bunny_status: z.string().max(80).nullable().optional(),
    bunny_thumbnail_url: z.string().max(2048).nullable().optional(),
    bunny_video_id: z.string().max(200).nullable().optional(),
    munowatch_movie_id: z.string().max(120).nullable().optional(),
    munowatch_series_code: z.string().max(120).nullable().optional(),
    subtitle_label: z.string().max(120).nullable().optional(),
    subtitle_url: z.string().max(2048).nullable().optional(),
    video_path: z.string().max(1024).nullable().optional(),
    video_url: z.string().max(2048).nullable().optional(),
    yocinema_episode: z.number().int().min(0).nullable().optional(),
    yocinema_movie_id: z.string().max(120).nullable().optional(),
    yocinema_season: z.number().int().min(0).nullable().optional(),
  })
  .strict();

function cleanMediaSourcePatch(
  raw: z.infer<typeof MediaSourcePatchSchema>,
): TablesUpdate<"media_sources"> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k] = v;
  }
  return out as TablesUpdate<"media_sources">;
}

const SaveMovieInput = z
  .object({
    id: z.string().uuid().optional(),
    row: z
      .object({
        title: z.string().trim().min(1).max(300),
        slug: z.string().trim().min(1).max(300),
        description: z.string().max(5000),
        release_year: z.number().int().min(1900).max(2100),
        duration_minutes: z.number().int().min(0).max(2000),
        age_rating: z.string().max(32),
        rating: z.number().min(0).max(10),
        cast_members: z.array(z.string().max(120)).max(60),
        director: z.string().max(200),
        poster_url: z.string().max(2048),
        backdrop_url: z.string().max(2048),
        trailer_url: z.string().max(2048),
        qualities: z.array(z.string().max(40)).max(20),
        is_featured: z.boolean(),
        published: z.boolean(),
      })
      .strict(),
    genreIds: z.array(z.string().uuid()).max(30),
    categoryIds: z.array(z.string().uuid()).max(30),
    mediaSource: MediaSourcePatchSchema,
  })
  .strict();

export const saveAdminMovieFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof SaveMovieInput>) => SaveMovieInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const row = { ...data.row, updated_at: new Date().toISOString() };
    const res = data.id
      ? await supabaseAdmin.from("movies").update(row).eq("id", data.id).select("id").single()
      : await supabaseAdmin.from("movies").insert(row).select("id").single();
    if (res.error) throw new Error(res.error.message);
    const id = res.data.id;

    const mediaPatch = cleanMediaSourcePatch(data.mediaSource);
    const [, , existingMediaRes] = await Promise.all([
      supabaseAdmin.from("movie_genres").delete().eq("movie_id", id),
      supabaseAdmin.from("movie_categories").delete().eq("movie_id", id),
      supabaseAdmin.from("media_sources").select("id").eq("movie_id", id).maybeSingle(),
    ]);

    const [, , r2] = await Promise.all([
      data.genreIds.length
        ? supabaseAdmin
            .from("movie_genres")
            .insert(data.genreIds.map((genre_id) => ({ movie_id: id, genre_id })))
        : Promise.resolve({ error: null }),
      data.categoryIds.length
        ? supabaseAdmin
            .from("movie_categories")
            .insert(data.categoryIds.map((category_id) => ({ movie_id: id, category_id })))
        : Promise.resolve({ error: null }),
      existingMediaRes.data
        ? supabaseAdmin.from("media_sources").update(mediaPatch).eq("id", existingMediaRes.data.id)
        : supabaseAdmin.from("media_sources").insert({ movie_id: id, ...mediaPatch }),
    ]);
    if (r2.error) throw new Error(r2.error.message);

    const { invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();

    await logAdminAction({
      actor,
      action: data.id ? "admin.movie.update" : "admin.movie.create",
      targetType: "movie",
      targetId: id,
      metadata: { title: row.title, published: row.published, is_featured: row.is_featured },
    });
    return { ok: true, id };
  });

const ToggleMovieFlagInput = z.object({
  id: z.string().uuid(),
  field: z.enum(["is_featured", "published"]),
  value: z.boolean(),
});

export const toggleAdminMovieFlagFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof ToggleMovieFlagInput>) => ToggleMovieFlagInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const patch =
      data.field === "published"
        ? { published: data.value, updated_at: new Date().toISOString() }
        : { is_featured: data.value };
    const { error } = await supabaseAdmin.from("movies").update(patch).eq("id", data.id);
    if (error) throw new Error(error.message);

    const { invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();

    await logAdminAction({
      actor,
      action: `admin.movie.toggle_${data.field}`,
      targetType: "movie",
      targetId: data.id,
      metadata: { [data.field]: data.value },
    });
    return { ok: true };
  });

const BulkSetDbMoviesPublishedInput = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
  published: z.boolean(),
});

export const bulkSetDbMoviesPublishedFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof BulkSetDbMoviesPublishedInput>) =>
    BulkSetDbMoviesPublishedInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const uniqueIds = [...new Set(data.ids)];
    const { error } = await supabaseAdmin
      .from("movies")
      .update({ published: data.published, updated_at: new Date().toISOString() })
      .in("id", uniqueIds);
    if (error) throw new Error(error.message);

    const { invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();

    await logAdminAction({
      actor,
      action: data.published ? "admin.movie.bulk_publish" : "admin.movie.bulk_unpublish",
      targetType: "movie",
      targetId: uniqueIds[0] ?? "bulk",
      metadata: { count: uniqueIds.length, published: data.published },
    });
    return { ok: true, count: uniqueIds.length, published: data.published };
  });

export type AdminLiveCatalogMovieRow = {
  itemKey: string;
  source: "live" | "axis";
  munowatchId: string | null;
  detailPath: string | null;
  slug: string | null;
  title: string;
  posterUrl: string;
  vjName: string;
  releaseYear: number | null;
  genres: string[];
  published: boolean;
  unpublishedAt: string | null;
  unpublishedReason: string;
};

const AdminLiveMoviesQueryInput = z
  .object({
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(5).max(100).optional(),
    search: z.string().trim().max(120).optional(),
    status: z.enum(["all", "published", "unpublished"]).optional(),
    source: z.enum(["live", "axis", "all"]).optional(),
  })
  .optional();

export const getAdminLiveMoviesFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof AdminLiveMoviesQueryInput>) =>
    AdminLiveMoviesQueryInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);

    const { page, pageSize } = normalizePagination(data?.page, data?.pageSize, {
      defaultPageSize: 25,
      maxPageSize: 100,
    });
    const search = (data?.search ?? "").trim();
    const searchLower = search.toLowerCase();
    const statusFilter = data?.status ?? "all";
    const sourceFilter = data?.source ?? "live";

    const [
      {
        buildUnpublishedMovieKey,
        getUnpublishedMoviesSnapshot,
        isAxisTitleUnpublished,
        isLiveMovieUnpublished,
      },
      { loadLiveMunowatchCatalog, searchLiveMunowatch },
    ] = await Promise.all([
      import("./unpublished-movies.server"),
      import("./munowatch-live.server"),
    ]);

    const unpublishedSnap = await getUnpublishedMoviesSnapshot({ forceRefresh: true });
    const rowsByKey = new Map<string, AdminLiveCatalogMovieRow>();

    // 1. Live Translated movies (MunoWatch / SoftWatch)
    if (sourceFilter === "live" || sourceFilter === "all") {
      const [liveCatalog, liveSearchHits] = await Promise.all([
        loadLiveMunowatchCatalog({ includeUnpublished: true }).catch(() => ({
          movies: [],
          series: [],
        })),
        search.length >= 2
          ? searchLiveMunowatch(search, "movie", {
              maxWaitMs: 1_200,
              includeUnpublished: true,
            }).catch(() => ({ movies: [], series: [] }))
          : Promise.resolve({ movies: [], series: [] }),
      ]);

      const combinedLive = [...liveCatalog.movies, ...liveSearchHits.movies];
      for (const m of combinedLive) {
        const key = buildUnpublishedMovieKey({
          source: "live",
          munowatchId: m.munowatch_id ?? null,
          slug: m.slug,
        });
        if (!key || rowsByKey.has(key)) continue;
        const hiddenRec = unpublishedSnap.byKey.get(key) ?? null;
        const isUnpublished = Boolean(hiddenRec) || isLiveMovieUnpublished(m, unpublishedSnap);
        rowsByKey.set(key, {
          itemKey: key,
          source: "live",
          munowatchId: m.munowatch_id ?? null,
          detailPath: null,
          slug: m.slug,
          title: m.title,
          posterUrl: m.poster_url ?? "",
          vjName: m.vj_name ?? "",
          releaseYear: Number.isFinite(m.release_year) && m.release_year > 0 ? m.release_year : null,
          genres: m.genres.map((g) => g.name).filter(Boolean),
          published: !isUnpublished,
          unpublishedAt: hiddenRec?.unpublishedAt ?? null,
          unpublishedReason: hiddenRec?.reason ?? "",
        });
      }
    }

    // 2. Non-Translated / Nollywood (Axis) movies when requested
    if (sourceFilter === "axis" || (sourceFilter === "all" && statusFilter !== "unpublished")) {
      try {
        const axis = await import("./yocinema-axis.server");
        const subjects =
          search.length >= 2
            ? (await axis.searchAxis({ q: search, limit: 50 })).results
            : await axis.getAxisTrending(60, null);
        for (const s of subjects) {
          if (!s.detailPath) continue;
          const key = buildUnpublishedMovieKey({
            source: "axis",
            detailPath: s.detailPath,
          });
          if (!key || rowsByKey.has(key)) continue;
          const hiddenRec = unpublishedSnap.byKey.get(key) ?? null;
          const isUnpublished =
            Boolean(hiddenRec) || isAxisTitleUnpublished(s.detailPath, unpublishedSnap);
          const yrMatch = /\b(19\d{2}|20\d{2})\b/.exec(s.releaseDate ?? "");
          rowsByKey.set(key, {
            itemKey: key,
            source: "axis",
            munowatchId: null,
            detailPath: s.detailPath,
            slug: null,
            title: s.title,
            posterUrl: s.cover ?? "",
            vjName: s.country ?? "",
            releaseYear: yrMatch ? Number(yrMatch[1]) : null,
            genres: (s.genre ?? "")
              .split(/[,/|]/)
              .map((g) => g.trim())
              .filter(Boolean),
            published: !isUnpublished,
            unpublishedAt: hiddenRec?.unpublishedAt ?? null,
            unpublishedReason: hiddenRec?.reason ?? "",
          });
        }
      } catch {
        // Axis upstream may be unavailable; still include persisted unpublished Axis items below
      }
    }

    // 3. Always include persisted unpublished items matching the source filter so admins can always restore them
    for (const rec of unpublishedSnap.items) {
      if (sourceFilter !== "all" && rec.source !== sourceFilter) continue;
      const existing = rowsByKey.get(rec.itemKey);
      if (existing) {
        existing.published = false;
        existing.unpublishedAt = rec.unpublishedAt;
        existing.unpublishedReason = rec.reason;
      } else {
        rowsByKey.set(rec.itemKey, {
          itemKey: rec.itemKey,
          source: rec.source,
          munowatchId: rec.munowatchId,
          detailPath: rec.detailPath,
          slug: rec.slug,
          title: rec.title,
          posterUrl: rec.posterUrl,
          vjName: rec.vjName,
          releaseYear: rec.releaseYear,
          genres: [],
          published: false,
          unpublishedAt: rec.unpublishedAt,
          unpublishedReason: rec.reason,
        });
      }
    }

    let allRows = [...rowsByKey.values()];

    if (searchLower) {
      allRows = allRows.filter(
        (row) =>
          row.title.toLowerCase().includes(searchLower) ||
          (row.slug ?? "").toLowerCase().includes(searchLower) ||
          (row.detailPath ?? "").toLowerCase().includes(searchLower) ||
          (row.munowatchId ?? "").toLowerCase().includes(searchLower) ||
          row.vjName.toLowerCase().includes(searchLower) ||
          row.genres.some((g) => g.toLowerCase().includes(searchLower)),
      );
    }

    const totalPublished = allRows.filter((r) => r.published).length;
    const totalUnpublished = allRows.filter((r) => !r.published).length;

    if (statusFilter === "published") {
      allRows = allRows.filter((r) => r.published);
    } else if (statusFilter === "unpublished") {
      allRows = allRows.filter((r) => !r.published);
    }

    if (statusFilter === "unpublished") {
      allRows.sort((a, b) => (b.unpublishedAt ?? "").localeCompare(a.unpublishedAt ?? ""));
    }

    const total = allRows.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * pageSize;
    const items = allRows.slice(start, start + pageSize);

    return {
      ...buildPaginatedResult(items, total, safePage, pageSize),
      summary: {
        totalPublished,
        totalUnpublished,
        totalStoredUnpublished: unpublishedSnap.items.length,
        totalLiveUnpublished: unpublishedSnap.items.filter((i) => i.source === "live").length,
        totalAxisUnpublished: unpublishedSnap.items.filter((i) => i.source === "axis").length,
        storageBackend: unpublishedSnap.storageBackend,
      },
    };
  });

const ExternalMovieModerationItemSchema = z.object({
  source: z.enum(["live", "axis"]),
  itemKey: z.string().trim().max(240).optional(),
  munowatchId: z.string().trim().max(80).nullable().optional(),
  detailPath: z.string().trim().max(200).nullable().optional(),
  slug: z.string().trim().max(200).nullable().optional(),
  title: z.string().trim().min(1).max(240),
  posterUrl: z.string().trim().max(600).nullable().optional(),
  vjName: z.string().trim().max(120).nullable().optional(),
  releaseYear: z.number().int().min(1888).max(2100).nullable().optional(),
});

const SetExternalMoviesPublishedInput = z.object({
  published: z.boolean(),
  reason: z.string().trim().max(300).optional(),
  items: z.array(ExternalMovieModerationItemSchema).min(1).max(200),
});

export const setExternalMoviesPublishedFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof SetExternalMoviesPublishedInput>) =>
    SetExternalMoviesPublishedInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const {
      buildUnpublishedMovieKey,
      republishExternalMovies,
      unpublishExternalMovies,
    } = await import("./unpublished-movies.server");

    let count = 0;
    let totalUnpublished = 0;

    if (!data.published) {
      const res = await unpublishExternalMovies(
        data.items.map((item) => ({
          source: item.source,
          munowatchId: item.munowatchId ?? null,
          detailPath: item.detailPath ?? null,
          slug: item.slug ?? null,
          title: item.title,
          posterUrl: item.posterUrl ?? "",
          vjName: item.vjName ?? "",
          releaseYear: item.releaseYear ?? null,
          reason: data.reason ?? "",
        })),
        { userId: actor.userId, email: actor.email },
      );
      count = res.saved.length;
      totalUnpublished = res.snapshot.items.length;
    } else {
      const keys = data.items
        .map(
          (item) =>
            item.itemKey?.trim() ||
            buildUnpublishedMovieKey({
              source: item.source,
              munowatchId: item.munowatchId ?? null,
              detailPath: item.detailPath ?? null,
              slug: item.slug ?? null,
            }),
        )
        .filter((k): k is string => Boolean(k));
      const res = await republishExternalMovies(keys);
      count = res.removedKeys.length;
      totalUnpublished = res.snapshot.items.length;
    }

    await logAdminAction({
      actor,
      action: data.published ? "admin.movie.republish_external" : "admin.movie.unpublish_external",
      targetType: "catalog_unpublished_movies",
      targetId: data.items[0]?.itemKey || data.items[0]?.slug || data.items[0]?.detailPath || "bulk",
      metadata: {
        count,
        published: data.published,
        sampleTitles: data.items.slice(0, 5).map((i) => i.title),
      },
    });

    return { ok: true, count, published: data.published, totalUnpublished };
  });

const QuickUnpublishMovieInput = z.object({
  movieId: z.string().trim().max(80).nullable().optional(),
  slug: z.string().trim().max(200).nullable().optional(),
  munowatchId: z.string().trim().max(80).nullable().optional(),
  detailPath: z.string().trim().max(200).nullable().optional(),
  title: z.string().trim().min(1).max(240),
  posterUrl: z.string().trim().max(600).nullable().optional(),
  vjName: z.string().trim().max(120).nullable().optional(),
  releaseYear: z.number().int().min(1888).max(2100).nullable().optional(),
  reason: z.string().trim().max(300).optional(),
});

export const unpublishCatalogMovieQuickFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof QuickUnpublishMovieInput>) =>
    QuickUnpublishMovieInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { invalidateCatalogCache } = await import("./cache.server");
    const { unpublishExternalMovies } = await import("./unpublished-movies.server");

    let unpublishedDb = false;
    let unpublishedExternal = false;

    if (data.detailPath) {
      const res = await unpublishExternalMovies(
        [
          {
            source: "axis",
            detailPath: data.detailPath,
            title: data.title,
            posterUrl: data.posterUrl ?? "",
            vjName: data.vjName ?? "",
            releaseYear: data.releaseYear ?? null,
            reason: data.reason ?? "",
          },
        ],
        { userId: actor.userId, email: actor.email },
      );
      unpublishedExternal = res.saved.length > 0;
    } else {
      const isLiveTarget = Boolean(data.munowatchId) || Boolean(data.slug && /-mw-\d+$/i.test(data.slug));
      if (isLiveTarget) {
        const res = await unpublishExternalMovies(
          [
            {
              source: "live",
              munowatchId: data.munowatchId ?? null,
              slug: data.slug ?? null,
              title: data.title,
              posterUrl: data.posterUrl ?? "",
              vjName: data.vjName ?? "",
              releaseYear: data.releaseYear ?? null,
              reason: data.reason ?? "",
            },
          ],
          { userId: actor.userId, email: actor.email },
        );
        unpublishedExternal = res.saved.length > 0;
      }

      try {
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const nowIso = new Date().toISOString();
        const isUuid = Boolean(
          data.movieId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.movieId),
        );
        if (isUuid && data.movieId) {
          const { data: updated } = await supabaseAdmin
            .from("movies")
            .update({ published: false, updated_at: nowIso })
            .eq("id", data.movieId)
            .select("id");
          if (updated && updated.length > 0) unpublishedDb = true;
        }
        if (!unpublishedDb && data.slug) {
          const { data: updatedBySlug } = await supabaseAdmin
            .from("movies")
            .update({ published: false, updated_at: nowIso })
            .eq("slug", data.slug)
            .select("id");
          if (updatedBySlug && updatedBySlug.length > 0) unpublishedDb = true;
        }
      } catch {
        // Ignore DB lookup errors if already unpublished in live moderation store
      }
    }

    invalidateCatalogCache();

    await logAdminAction({
      actor,
      action: "admin.movie.quick_unpublish",
      targetType: data.detailPath ? "axis_movie" : "movie",
      targetId: data.detailPath || data.slug || data.movieId || data.munowatchId || "unknown",
      metadata: {
        title: data.title,
        unpublishedDb,
        unpublishedExternal,
      },
    });

    return { ok: true, unpublishedDb, unpublishedExternal };
  });

export const deleteAdminMovieFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof DeleteByIdInput>) => DeleteByIdInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { error } = await supabaseAdmin.from("movies").delete().eq("id", data.id);
    if (error) throw new Error(error.message);

    const { invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();

    await logAdminAction({
      actor,
      action: "admin.movie.delete",
      targetType: "movie",
      targetId: data.id,
    });
    return { ok: true };
  });

export const purgeAllCatalogMoviesAndSeriesFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { invalidateCatalogCache, playUrlCache } = await import("./cache.server");
    const { invalidateStreamMediaCaches } = await import("./storage-stream.server");

    const countTable = async (table: "movies" | "series"): Promise<number> => {
      const { count } = await supabaseAdmin
        .from(table)
        .select("id", { head: true, count: "exact" });
      return count ?? 0;
    };

    const [moviesBefore, seriesBefore] = await Promise.all([
      countTable("movies"),
      countTable("series"),
    ]);

    // Clean dependent and auxiliary movie tables first; ignore optional tables if not migrated
    const auxTables = [
      "playback_failure_reports",
      "streaming_import_runs",
      "movie_streaming_sources",
      "munowatch_channels",
      "munowatch_sync_logs",
      "yocinema_sync_logs",
      "watch_history",
      "watchlist",
      "media_sources",
      "movie_genres",
      "movie_categories",
      "episodes",
    ] as const;

    for (const table of auxTables) {
      try {
        await (
          supabaseAdmin as unknown as {
            from: (t: string) => {
              delete: () => { not: (col: string, op: string, val: null) => Promise<unknown> };
            };
          }
        )
          .from(table)
          .delete()
          .not("id", "is", null);
      } catch {
        // Optional or junction table without id column — handled below or via ON DELETE CASCADE
      }
    }

    // Delete junction tables that do not have an `id` column
    await Promise.allSettled([
      supabaseAdmin.from("movie_genres").delete().not("movie_id", "is", null),
      supabaseAdmin.from("movie_categories").delete().not("movie_id", "is", null),
    ]);

    const [seriesDel, moviesDel] = await Promise.all([
      supabaseAdmin.from("series").delete().not("id", "is", null),
      supabaseAdmin.from("movies").delete().not("id", "is", null),
    ]);

    if (seriesDel.error) throw new Error(`Failed deleting series: ${seriesDel.error.message}`);
    if (moviesDel.error) throw new Error(`Failed deleting movies: ${moviesDel.error.message}`);

    invalidateCatalogCache();
    invalidateStreamMediaCaches();
    playUrlCache.clear();

    await logAdminAction({
      actor,
      action: "admin.catalog.purge_all",
      targetType: "catalog",
      metadata: { deletedMovies: moviesBefore, deletedSeries: seriesBefore },
    });

    return {
      ok: true,
      deletedMovies: moviesBefore,
      deletedSeries: seriesBefore,
    };
  });

const SaveSeriesInput = z.object({
  id: z.string().uuid().optional(),
  row: z.object({
    title: z.string().min(1),
    slug: z.string().min(1),
    description: z.string(),
    release_year: z.number().int(),
    age_rating: z.string(),
    rating: z.number(),
    genre: z.string(),
    cast_members: z.array(z.string()),
    poster_url: z.string(),
    backdrop_url: z.string(),
    trailer_url: z.string(),
    is_featured: z.boolean(),
  }),
});

export const saveAdminSeriesFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof SaveSeriesInput>) => SaveSeriesInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const res = data.id
      ? await supabaseAdmin.from("series").update(data.row).eq("id", data.id).select("id").single()
      : await supabaseAdmin.from("series").insert(data.row).select("id").single();
    if (res.error) throw new Error(res.error.message);

    const { invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();

    await logAdminAction({
      actor,
      action: data.id ? "admin.series.update" : "admin.series.create",
      targetType: "series",
      targetId: res.data.id,
      metadata: { title: data.row.title },
    });
    return { ok: true, id: res.data.id };
  });

export const deleteAdminSeriesFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof DeleteByIdInput>) => DeleteByIdInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { error } = await supabaseAdmin.from("series").delete().eq("id", data.id);
    if (error) throw new Error(error.message);

    const { invalidateCatalogCache } = await import("./cache.server");
    invalidateCatalogCache();

    await logAdminAction({
      actor,
      action: "admin.series.delete",
      targetType: "series",
      targetId: data.id,
    });
    return { ok: true };
  });

const SaveEpisodeInput = z
  .object({
    id: z.string().uuid().optional(),
    row: z
      .object({
        series_id: z.string().uuid(),
        season_number: z.number().int().min(1).max(200),
        episode_number: z.number().int().min(1).max(5000),
        title: z.string().trim().min(1).max(300),
        description: z.string().max(5000),
        duration_minutes: z.number().int().min(0).max(2000),
        thumbnail_url: z.string().max(2048),
      })
      .strict(),
    mediaSource: MediaSourcePatchSchema,
  })
  .strict();

export const saveAdminEpisodeFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof SaveEpisodeInput>) => SaveEpisodeInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const res = data.id
      ? await supabaseAdmin.from("episodes").update(data.row).eq("id", data.id).select("id").single()
      : await supabaseAdmin.from("episodes").insert(data.row).select("id").single();
    if (res.error) throw new Error(res.error.message);
    const epId = res.data.id;

    const { data: ex } = await supabaseAdmin
      .from("media_sources")
      .select("id")
      .eq("episode_id", epId)
      .maybeSingle();
    const mediaPatch = cleanMediaSourcePatch(data.mediaSource);
    const r2 = ex
      ? await supabaseAdmin.from("media_sources").update(mediaPatch).eq("id", ex.id)
      : await supabaseAdmin.from("media_sources").insert({ episode_id: epId, ...mediaPatch });
    if (r2.error) throw new Error(r2.error.message);

    await logAdminAction({
      actor,
      action: data.id ? "admin.episode.update" : "admin.episode.create",
      targetType: "episode",
      targetId: epId,
      metadata: {
        series_id: data.row.series_id,
        season_number: data.row.season_number,
        episode_number: data.row.episode_number,
      },
    });
    return { ok: true, id: epId };
  });

export const deleteAdminEpisodeFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof DeleteByIdInput>) => DeleteByIdInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { error } = await supabaseAdmin.from("episodes").delete().eq("id", data.id);
    if (error) throw new Error(error.message);

    await logAdminAction({
      actor,
      action: "admin.episode.delete",
      targetType: "episode",
      targetId: data.id,
    });
    return { ok: true };
  });

export const getAdminAuditLogsFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabaseAdmin as any)
      .from("admin_audit_logs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) return [];
    const rows = (data ?? []) as Array<{
      id: string;
      actor_user_id: string;
      actor_email: string;
      action: string;
      target_type: string;
      target_id: string;
      metadata: unknown;
      ip_hint: string;
      aal: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      actor_user_id: r.actor_user_id,
      actor_email: r.actor_email,
      action: r.action,
      target_type: r.target_type,
      target_id: r.target_id,
      metadataJson: JSON.stringify(r.metadata ?? {}),
      ip_hint: r.ip_hint,
      aal: r.aal,
      created_at: r.created_at,
    }));
  });

export type AdminSecurityEventItem = {
  id: string;
  eventType: string;
  severity: string;
  identifierHint: string;
  ipHint: string;
  requestPath: string;
  statusCode: number | null;
  reason: string;
  detailsJson: string;
  createdAt: string;
};

export type AdminSuspiciousIpRow = {
  ipHint: string;
  totalEvents: number;
  failedLogins: number;
  lockouts: number;
  rateLimitViolations: number;
  suspiciousAlerts: number;
  distinctAccounts: number;
  lastSeenAt: string;
};

export const getAdminSecurityEventsFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { listAccountLockoutsForAdmin } = await import("./auth-security.server");
    const { getRecentInMemorySecurityEvents, redactLogValue } = await import(
      "./security-log.server"
    );

    const [dbEventsRes, lockouts] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabaseAdmin as any)
        .from("security_audit_events")
        .select(
          "id, event_type, severity, identifier_hint, ip_hint, request_path, status_code, reason, details, created_at",
        )
        .order("created_at", { ascending: false })
        .limit(200),
      listAccountLockoutsForAdmin(100),
    ]);

    const dbRows = (!dbEventsRes?.error && Array.isArray(dbEventsRes?.data)
      ? dbEventsRes.data
      : []) as Array<{
      id: string;
      event_type: string;
      severity: string;
      identifier_hint: string | null;
      ip_hint: string | null;
      request_path: string | null;
      status_code: number | null;
      reason: string | null;
      details: unknown;
      created_at: string;
    }>;

    const normalizedDbEvents: AdminSecurityEventItem[] = dbRows.map((row) => ({
      id: String(row.id),
      eventType: String(row.event_type ?? ""),
      severity: String(row.severity ?? "warn"),
      identifierHint: String(row.identifier_hint ?? ""),
      ipHint: String(row.ip_hint ?? "unknown"),
      requestPath: String(row.request_path ?? ""),
      statusCode: typeof row.status_code === "number" ? row.status_code : null,
      reason: String(row.reason ?? ""),
      detailsJson: JSON.stringify(redactLogValue(row.details ?? {}) ?? {}),
      createdAt: String(row.created_at ?? new Date().toISOString()),
    }));

    // Merge recent in-memory redacted events when DB has fewer/no rows (e.g. local mode or before migration)
    const memEvents: AdminSecurityEventItem[] = getRecentInMemorySecurityEvents(200).map((e) => ({
      id: e.id,
      eventType: e.event,
      severity: e.severity,
      identifierHint: e.identifierHint ?? "",
      ipHint: e.ipHint || "unknown",
      requestPath: e.path || "",
      statusCode: e.statusCode ?? null,
      reason: e.reason ?? "",
      detailsJson: JSON.stringify(redactLogValue(e.details ?? {}) ?? {}),
      createdAt: e.ts,
    }));

    const events = normalizedDbEvents.length > 0 ? normalizedDbEvents : memEvents;

    const cutoff24hMs = Date.now() - 24 * 60 * 60_000;
    let failedLogins24h = 0;
    let rateLimitViolations24h = 0;
    let adminTargeted24h = 0;

    const ipMap = new Map<
      string,
      {
        totalEvents: number;
        failedLogins: number;
        lockouts: number;
        rateLimitViolations: number;
        suspiciousAlerts: number;
        accounts: Set<string>;
        lastSeenAt: string;
      }
    >();

    for (const ev of events) {
      const tsMs = Date.parse(ev.createdAt);
      const isRecent24h = Number.isFinite(tsMs) && tsMs >= cutoff24hMs;
      const isFailedLogin =
        ev.eventType === "auth.login_failed" || ev.eventType === "auth.admin_login_failed";
      const isLockout =
        ev.eventType === "auth.login_lockout" || ev.eventType === "auth.admin_login_lockout";
      const isRateLimit =
        ev.eventType === "api.rate_limited" ||
        ev.eventType.endsWith("_rate_limited") ||
        ev.statusCode === 429;
      const isSuspicious = ev.eventType === "auth.suspicious_ip";
      const isAdminAlert =
        ev.eventType === "auth.admin_login_failed" ||
        ev.eventType === "auth.admin_login_lockout" ||
        ev.eventType === "admin.mfa_required";

      if (isRecent24h) {
        if (isFailedLogin) failedLogins24h += 1;
        if (isRateLimit) rateLimitViolations24h += 1;
        if (isAdminAlert) adminTargeted24h += 1;
      }

      if (ev.ipHint && ev.ipHint !== "unknown") {
        let agg = ipMap.get(ev.ipHint);
        if (!agg) {
          agg = {
            totalEvents: 0,
            failedLogins: 0,
            lockouts: 0,
            rateLimitViolations: 0,
            suspiciousAlerts: 0,
            accounts: new Set<string>(),
            lastSeenAt: ev.createdAt,
          };
          ipMap.set(ev.ipHint, agg);
        }
        agg.totalEvents += 1;
        if (isFailedLogin) agg.failedLogins += 1;
        if (isLockout) agg.lockouts += 1;
        if (isRateLimit) agg.rateLimitViolations += 1;
        if (isSuspicious) agg.suspiciousAlerts += 1;
        if (ev.identifierHint) agg.accounts.add(ev.identifierHint);
        if (ev.createdAt > agg.lastSeenAt) agg.lastSeenAt = ev.createdAt;
      }
    }

    const suspiciousIps: AdminSuspiciousIpRow[] = Array.from(ipMap.entries())
      .map(([ipHint, agg]) => ({
        ipHint,
        totalEvents: agg.totalEvents,
        failedLogins: agg.failedLogins,
        lockouts: agg.lockouts,
        rateLimitViolations: agg.rateLimitViolations,
        suspiciousAlerts: agg.suspiciousAlerts,
        distinctAccounts: agg.accounts.size,
        lastSeenAt: agg.lastSeenAt,
      }))
      .filter(
        (row) =>
          row.suspiciousAlerts > 0 ||
          row.lockouts > 0 ||
          row.rateLimitViolations > 0 ||
          row.failedLogins >= 3 ||
          row.distinctAccounts >= 3,
      )
      .sort(
        (a, b) =>
          b.suspiciousAlerts * 10 +
          b.lockouts * 5 +
          b.rateLimitViolations * 3 +
          b.failedLogins -
          (a.suspiciousAlerts * 10 + a.lockouts * 5 + a.rateLimitViolations * 3 + a.failedLogins),
      )
      .slice(0, 50);

    const activeLockoutsCount = lockouts.filter((l) => l.isCurrentlyLocked).length;

    return {
      summary: {
        failedLogins24h,
        activeLockoutsCount,
        suspiciousIpsCount: suspiciousIps.length,
        rateLimitViolations24h,
        repeatedAttemptsAccountsCount: lockouts.filter((l) => l.failedAttempts >= 2).length,
        adminTargeted24h,
      },
      lockouts,
      suspiciousIps,
      events,
    };
  });

const UnlockAccountInput = z.object({
  email: z.string().trim().min(3, "Account email is required").max(254),
});

export const unlockAdminAccountLockoutFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof UnlockAccountInput>) => UnlockAccountInput.parse(data))
  .handler(async ({ context, data }) => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { normalizeEmailForSecurity, resetAccountLockout } = await import(
      "./auth-security.server"
    );
    const { logSecurityEvent, maskIdentifierForLog } = await import("./security-log.server");

    const normalized = normalizeEmailForSecurity(data.email);
    await resetAccountLockout({ email: normalized });

    const masked = maskIdentifierForLog(normalized) ?? "***";
    logSecurityEvent({
      event: "auth.account_unlocked",
      severity: "info",
      userId: actor.userId,
      identifier: normalized,
      statusCode: 200,
      reason: "admin_manual_unlock",
      details: { unlockedByAdminId: actor.userId },
    });

    await logAdminAction({
      actor,
      action: "security.unlock_account_lockout",
      targetType: "account_lockout",
      targetId: masked,
      metadata: { identifierHint: masked },
    });

    return { ok: true };
  });

const RecordAdminMfaChangeInput = z.object({
  action: z.enum(["enrolled", "removed"]),
  factorId: z.string().trim().regex(SAFE_UUID_RE, "Invalid authenticator factor ID"),
  friendlyName: z.string().trim().max(80).optional(),
});

export const recordAdminMfaChangeFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof RecordAdminMfaChangeInput>) =>
    RecordAdminMfaChangeInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const {
      requireAdminAccess,
      invalidateAdminAuthCache,
      inspectAdminSession,
      logAdminAction,
    } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);

    invalidateAdminAuthCache(actor.userId);
    const updatedSession = await inspectAdminSession(context, { bypassCache: true });

    await logAdminAction({
      actor,
      action:
        data.action === "enrolled"
          ? "security.mfa_authenticator_enrolled"
          : "security.mfa_authenticator_removed",
      targetType: "mfa_totp_factor",
      targetId: data.factorId,
      metadata: {
        friendlyName: (data.friendlyName ?? "").slice(0, 80),
        hasVerifiedMfa: updatedSession.hasVerifiedMfa,
      },
    });

    return { ok: true, session: updatedSession };
  });

export const requestAdminMfaRecoveryFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { getRequest } = await import("@tanstack/react-start/server");
    const { createClient } = await import("@supabase/supabase-js");
    const {
      requireAdminAccess,
      logAdminAction,
      maskAdminEmailForDisplay,
    } = await import("./admin-auth.server");
    const { enforceAuthEndpointRateLimits } = await import("./auth-security.server");
    const { getPublicSiteOrigin } = await import("./env.server");
    const { resolveServerSupabaseConfig } = await import("./supabase-url.server");
    const { createDirectSupabaseFetch } = await import("./supabase-config");

    const actor = await requireAdminAccess(context, { allowMfaSetup: true });
    if (!actor.email || !actor.email.includes("@")) {
      throw new Error("No verified email address is linked to this admin account.");
    }

    const request = getRequest();
    if (request) {
      const rl = await enforceAuthEndpointRateLimits({
        action: "forgot-password",
        request,
        identifier: actor.email,
      });
      if (!rl.allowed) {
        throw new Error(
          "Too many recovery email requests. Please wait a few minutes before trying again.",
        );
      }
    }

    const { resolveTrustedEmailSiteOrigin } = await import("./env.server");
    const cfg = resolveServerSupabaseConfig();
    if (!cfg.url || !cfg.publishableKey) {
      throw new Error("Email recovery is unavailable in this environment.");
    }

    const origin = resolveTrustedEmailSiteOrigin(request);
    if (!origin) {
      throw new Error(
        "Email recovery link cannot be generated right now because PUBLIC_SITE_URL is not configured.",
      );
    }
    const emailRedirectTo = `${origin}/admin?mfa_recovery=1`;

    // Use implicit flow so clicking the recovery link works across any email client or browser tab
    const authClient = createClient(cfg.url, cfg.publishableKey, {
      global: { fetch: createDirectSupabaseFetch(cfg.publishableKey) },
      auth: {
        flowType: "implicit",
        storage: undefined,
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const otpRes = await authClient.auth.signInWithOtp({
      email: actor.email,
      options: {
        shouldCreateUser: false,
        emailRedirectTo,
      },
    });

    if (otpRes.error) {
      throw new Error(
        otpRes.error.message || "Could not send recovery email. Please try again in a moment.",
      );
    }

    const maskedEmail = maskAdminEmailForDisplay(actor.email);
    await logAdminAction({
      actor,
      action: "security.mfa_recovery_requested",
      targetType: "mfa_totp_factor",
      targetId: actor.userId,
      metadata: { emailHint: maskedEmail },
    });

    return { ok: true, maskedEmail };
  });

const CompleteAdminMfaRecoveryInput = z.object({
  mode: z.enum(["otp", "email_link"]),
  code: z.string().trim().max(16).optional(),
});

export const completeAdminMfaRecoveryFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: z.infer<typeof CompleteAdminMfaRecoveryInput>) =>
    CompleteAdminMfaRecoveryInput.parse(data),
  )
  .handler(async ({ context, data }) => {
    const { getRequest } = await import("@tanstack/react-start/server");
    const { createClient } = await import("@supabase/supabase-js");
    const {
      requireAdminAccess,
      hasRecentEmailOtpAmr,
      deleteAllUserMfaFactors,
      invalidateAdminAuthCache,
      logAdminAction,
    } = await import("./admin-auth.server");
    const { invalidateAuthCacheForUser } = await import("@/integrations/supabase/auth-middleware");
    const { enforceAuthEndpointRateLimits } = await import("./auth-security.server");
    const { resolveServerSupabaseConfig } = await import("./supabase-url.server");
    const { createDirectSupabaseFetch } = await import("./supabase-config");
    const { logSecurityEvent } = await import("./security-log.server");

    const actor = await requireAdminAccess(context, { allowMfaSetup: true });
    if (!actor.email || !actor.email.includes("@")) {
      throw new Error("No verified email address is linked to this admin account.");
    }

    const request = getRequest();
    if (request) {
      const rl = await enforceAuthEndpointRateLimits({
        action: "mfa-verify",
        request,
        identifier: actor.email,
      });
      if (!rl.allowed) {
        throw new Error("Too many recovery attempts. Please wait a few minutes and try again.");
      }
    }

    if (data.mode === "otp") {
      const cleanCode = (data.code ?? "").replace(/[^0-9]/g, "");
      if (cleanCode.length < 6 || cleanCode.length > 8) {
        throw new Error("Enter the 6-digit verification code from your email.");
      }

      const cfg = resolveServerSupabaseConfig();
      if (!cfg.url || !cfg.publishableKey) {
        throw new Error("Email verification is unavailable in this environment.");
      }

      const authClient = createClient(cfg.url, cfg.publishableKey, {
        global: { fetch: createDirectSupabaseFetch(cfg.publishableKey) },
        auth: {
          storage: undefined,
          persistSession: false,
          autoRefreshToken: false,
        },
      });

      let verifiedUserId: string | null = null;
      for (const otpType of ["email", "magiclink"] as const) {
        const res = await authClient.auth.verifyOtp({
          email: actor.email,
          token: cleanCode,
          type: otpType,
        });
        if (!res.error && res.data?.user?.id) {
          verifiedUserId = res.data.user.id;
          break;
        }
      }

      if (!verifiedUserId || verifiedUserId !== actor.userId) {
        logSecurityEvent({
          event: "auth.otp_failed",
          severity: "high",
          request: request ?? null,
          userId: actor.userId,
          identifier: actor.email,
          statusCode: 401,
          reason: "admin_mfa_recovery_otp_invalid",
        });
        throw new Error("Invalid or expired email verification code. Please request a new one.");
      }
    } else {
      // Verify the user's cryptographically signed JWT proves a fresh email magic-link login (<= 10m)
      if (!hasRecentEmailOtpAmr(context.claims?.amr)) {
        throw new Error(
          "Your email verification link was not detected or has expired. Click the recovery link in your email (within 10 minutes), or enter the verification code instead.",
        );
      }
    }

    const removedCount = await deleteAllUserMfaFactors(actor.userId);
    invalidateAdminAuthCache(actor.userId);
    invalidateAuthCacheForUser(actor.userId);

    await logAdminAction({
      actor,
      action: "security.mfa_recovery_completed",
      targetType: "mfa_totp_factor",
      targetId: actor.userId,
      metadata: {
        recoveryMethod: data.mode,
        removedCount,
      },
    });

    return { ok: true, removedCount };
  });
