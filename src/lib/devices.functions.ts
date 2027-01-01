import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  adminManageDeviceServer,
  getAdminDevicesDataServer,
  listUserDevicesServer,
  registerOrVerifyDeviceServer,
  removeOrRevokeUserDeviceServer,
  revokeCurrentDeviceOnLogout,
  updateDeviceLimitSettingServer,
  verifyActiveDeviceSessionServer,
  type AdminDevicesDashboardData,
  type RegisterDeviceResult,
  type UserDevicesListResult,
} from "./devices.server";

type AdminCheckContext = {
  userId: string;
  claims?: { email?: unknown; aal?: unknown; amr?: unknown };
};

async function assertAdmin(ctx: AdminCheckContext) {
  const { requireAdminAccess } = await import("./admin-auth.server");
  return requireAdminAccess(ctx);
}

async function extractClientIp(request?: Request): Promise<string | null> {
  if (!request) return null;
  const { getClientIpAddress } = await import("./rate-limit.server");
  const ip = getClientIpAddress(request);
  return ip === "unknown" ? null : ip;
}

/** Authenticated: register or verify the current browser/app device against the max-device limit. */
export const registerOrVerifyDeviceFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({
        deviceId: z.string().min(6).max(160),
        deviceName: z.string().max(100).optional(),
        deviceType: z.string().max(40).optional(),
        platform: z.enum(["web", "android"]).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }): Promise<RegisterDeviceResult> => {
    const req = getRequest();
    return registerOrVerifyDeviceServer({
      userId: context.userId,
      deviceId: data.deviceId,
      deviceName: data.deviceName ?? null,
      deviceType: data.deviceType ?? null,
      platform: data.platform ?? "web",
      userAgent: req?.headers.get("user-agent") ?? null,
      ipAddress: await extractClientIp(req),
    });
  });

/** Authenticated: verify whether the current device session is still active (not revoked or blocked). */
export const verifyDeviceSessionFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => z.object({ deviceId: z.string().min(6).max(160) }).parse(d))
  .handler(async ({ data, context }) =>
    verifyActiveDeviceSessionServer({
      userId: context.userId,
      deviceId: data.deviceId,
    }),
  );

/** Authenticated: list all active devices registered to the signed-in user. */
export const listMyDevicesFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z.object({ currentDeviceId: z.string().max(160).optional() }).optional().parse(d),
  )
  .handler(async ({ data, context }): Promise<UserDevicesListResult> =>
    listUserDevicesServer(context.userId, data?.currentDeviceId ?? null),
  );

/** Authenticated: remove a device or remotely log out a device owned by the current user. */
export const removeMyDeviceFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({
        deviceRecordId: z.string().uuid(),
        action: z.enum(["remove", "revoke"]).default("remove"),
      })
      .parse(d),
  )
  .handler(async ({ data, context }): Promise<UserDevicesListResult> =>
    removeOrRevokeUserDeviceServer({
      userId: context.userId,
      deviceRecordId: data.deviceRecordId,
      action: data.action,
      actorUserId: context.userId,
    }),
  );

/** Authenticated: revoke the current device slot cleanly on explicit logout. */
export const revokeCurrentDeviceOnLogoutFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) => z.object({ deviceId: z.string().min(6).max(160) }).parse(d))
  .handler(async ({ data, context }) => {
    await revokeCurrentDeviceOnLogout(context.userId, data.deviceId);
    return { ok: true };
  });

/** Admin: view paginated users' devices, registration history, and max-device limit setting. */
export const getAdminDevicesDataFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(5).max(100).optional(),
        status: z.enum(["all", "active", "revoked", "blocked"]).optional(),
        search: z.string().max(120).optional(),
        includeEvents: z.boolean().optional(),
      })
      .optional()
      .parse(d),
  )
  .handler(async ({ context, data }): Promise<AdminDevicesDashboardData> => {
    await assertAdmin(context);
    return getAdminDevicesDataServer(data);
  });

/** Admin: remove, revoke, temporarily block, or unblock a user's device. */
export const adminManageDeviceFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z
      .object({
        deviceRecordId: z.string().uuid(),
        action: z.enum(["remove", "revoke", "block", "unblock"]),
        blockHours: z.number().int().min(1).max(8760).optional(),
        reason: z.string().max(300).optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const actor = await assertAdmin(context);
    const res = await adminManageDeviceServer({
      adminUserId: context.userId,
      deviceRecordId: data.deviceRecordId,
      action: data.action,
      blockHours: data.blockHours,
      reason: data.reason,
    });
    const { logAdminAction } = await import("./admin-auth.server");
    await logAdminAction({
      actor,
      action: `admin.device.${data.action}`,
      targetType: "user_device",
      targetId: data.deviceRecordId,
      metadata: { blockHours: data.blockHours ?? null, reason: data.reason ?? "" },
    });
    return res;
  });

/** Super Admin: configure the maximum number of devices allowed per account (default 3). */
export const updateMaxDevicesSettingFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: unknown) =>
    z.object({ maxDevicesPerUser: z.number().int().min(1).max(20) }).parse(d),
  )
  .handler(async ({ data, context }) => {
    const actor = await assertAdmin(context);
    const res = await updateDeviceLimitSettingServer(context.userId, data.maxDevicesPerUser);
    const { logAdminAction } = await import("./admin-auth.server");
    await logAdminAction({
      actor,
      action: "admin.device.update_limit",
      targetType: "device_settings",
      targetId: "default",
      metadata: { maxDevicesPerUser: data.maxDevicesPerUser },
    });
    return res;
  });
