import { createStart, createCsrfMiddleware, createMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

import { isAbortError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { attachSupabaseAuth } from "@/integrations/supabase/auth-attacher";
import { resolveAllowedOrigins } from "./lib/http-security.server";
import {
  MaintenanceModeError,
  buildMaintenanceApi503Response,
  getMaintenanceSettings,
  isMaintenanceExemptServerFn,
  isRequestFromVerifiedAdmin,
  toPublicMaintenanceStatus,
} from "./lib/maintenance.server";

const maintenanceFunctionMiddleware = createMiddleware({ type: "function" }).server(
  async ({ next, serverFnMeta }) => {
    const fnName = serverFnMeta?.name;
    if (isMaintenanceExemptServerFn(fnName)) {
      return next();
    }

    const settings = await getMaintenanceSettings();
    if (!settings.maintenance_enabled) {
      return next();
    }

    let request: Request | null = null;
    try {
      request = getRequest();
    } catch {
      request = null;
    }

    if (request && (await isRequestFromVerifiedAdmin(request))) {
      return next();
    }

    throw new MaintenanceModeError(toPublicMaintenanceStatus(settings));
  },
);

const errorMiddleware = createMiddleware().server(async ({ next, request }) => {
  try {
    return await next();
  } catch (error) {
    if (isAbortError(error, request)) {
      return new Response(null, { status: 499 });
    }
    if (error instanceof MaintenanceModeError) {
      return buildMaintenanceApi503Response(
        error.status,
        request ?? new Request("http://localhost/"),
      );
    }
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    const url = request?.url ?? "";
    const isServerFn =
      request?.headers?.get("x-tsr-serverfn") === "true" || url.includes("/_serverFn");
    if (isServerFn) {
      const msg = error instanceof Error ? error.message : "Server function failed";
      const explicitStatus =
        error && typeof error === "object" && "status" in error && typeof error.status === "number"
          ? error.status
          : null;
      const status =
        explicitStatus === 403
          ? 403
          : msg.startsWith("Unauthorized")
            ? 401
            : msg === "Forbidden"
              ? 403
              : 500;
      if (status >= 500) {
        console.error("[ServerFn Error]", error);
      }
      const clientMessage =
        status >= 500 ? "Something went wrong. Please try again." : msg;
      return new Response(clientMessage, {
        status,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    console.error(error);
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
});

// Start installs this automatically when src/start.ts is absent; defining the
// file opts out, so re-add it explicitly to keep server functions protected
// from cross-site requests.
const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
  origin: (origin, ctx) => resolveAllowedOrigins(ctx.request).has(origin),
});

// requestMiddleware runs on every request; functionMiddleware runs on TanStack Start
// server functions to attach the Supabase user Bearer token and enforce server-side maintenance mode.
export const startInstance = createStart(() => ({
  functionMiddleware: [attachSupabaseAuth, maintenanceFunctionMiddleware],
  requestMiddleware: [errorMiddleware, csrfMiddleware],
}));
