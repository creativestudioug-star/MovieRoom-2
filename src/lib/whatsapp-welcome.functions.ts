// Admin-only server functions for managing Reawap WhatsApp Welcome Message settings.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import type { ReawapSendResult, WhatsAppWelcomeSettings } from "./whatsapp-welcome.server";

export type { ReawapSendResult, WhatsAppWelcomeSettings };

const UpdateWhatsAppWelcomeSchema = z.object({
  enabled: z.boolean(),
  welcomeMessage: z.string().trim().min(1, "Welcome message cannot be empty.").max(1500),
  apiBaseUrl: z.string().trim().max(255).nullable().optional(),
});

const SendTestWhatsAppSchema = z.object({
  phone: z.string().trim().min(7, "Enter a valid phone number.").max(32),
  sampleName: z.string().trim().max(80).optional(),
  messageOverride: z.string().trim().max(1500).optional(),
});

export const getAdminWhatsAppWelcomeSettingsFn = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<WhatsAppWelcomeSettings> => {
    const { requireAdminAccess } = await import("./admin-auth.server");
    await requireAdminAccess(context);
    const { getWhatsAppWelcomeSettings } = await import("./whatsapp-welcome.server");
    return getWhatsAppWelcomeSettings({ bypassCache: true });
  });

export const updateAdminWhatsAppWelcomeSettingsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((raw: unknown) => UpdateWhatsAppWelcomeSchema.parse(raw))
  .handler(async ({ context, data }): Promise<WhatsAppWelcomeSettings> => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const { updateWhatsAppWelcomeSettings } = await import("./whatsapp-welcome.server");

    const updated = await updateWhatsAppWelcomeSettings({
      enabled: data.enabled,
      welcomeMessage: data.welcomeMessage,
      ...(data.apiBaseUrl !== undefined ? { apiBaseUrl: data.apiBaseUrl } : {}),
      updatedBy: actor.userId,
    });

    await logAdminAction({
      actor,
      action: "admin.whatsapp_welcome.update",
      targetType: "whatsapp_welcome_settings",
      targetId: "global",
      metadata: {
        enabled: updated.enabled,
        apiBaseUrl: updated.apiBaseUrl,
        messageLength: updated.welcomeMessage.length,
        storageBackend: updated.storageBackend,
      },
    });

    return updated;
  });

export const sendTestWhatsAppWelcomeFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((raw: unknown) => SendTestWhatsAppSchema.parse(raw))
  .handler(async ({ context, data }): Promise<ReawapSendResult> => {
    const { requireAdminAccess, logAdminAction } = await import("./admin-auth.server");
    const actor = await requireAdminAccess(context);
    const {
      getWhatsAppWelcomeSettings,
      renderWhatsAppWelcomeMessage,
      sendReawapWhatsAppMessage,
    } = await import("./whatsapp-welcome.server");

    const settings = await getWhatsAppWelcomeSettings({ bypassCache: true });
    const template = data.messageOverride?.trim() || settings.welcomeMessage;
    const text = renderWhatsAppWelcomeMessage(template, {
      fullName: data.sampleName ?? "MovieStream Member",
    });

    const result = await sendReawapWhatsAppMessage({
      to: data.phone,
      text,
      baseUrl: settings.apiBaseUrl,
    });

    await logAdminAction({
      actor,
      action: "admin.whatsapp_welcome.test_send",
      targetType: "whatsapp_welcome_settings",
      targetId: "global",
      metadata: {
        ok: result.ok,
        httpStatus: result.httpStatus,
        code: result.ok ? result.status : result.code,
      },
    });

    return result;
  });
