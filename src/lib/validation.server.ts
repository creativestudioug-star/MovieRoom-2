// Centralized server-side input validation (strict Zod schemas), bounded JSON parsing,
// and user-content sanitization to prevent injection, XSS, mass assignment, and payload DoS.

import { z } from "zod";
import { apiErrorResponse } from "./http-security.server";
import { normaliseUgPhone } from "./subscription-rules";

export const DEFAULT_MAX_JSON_BYTES = 32 * 1024; // 32 KB
export const MAX_WEBHOOK_JSON_BYTES = 64 * 1024; // 64 KB

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
// eslint-disable-next-line no-control-regex
const HAS_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const DANGEROUS_HTML_RE = /[<>]/g;

/**
 * Strips NUL bytes and unsafe ASCII control characters, trims, and enforces max length.
 */
export function sanitizeTextInput(raw: string, maxLength = 256): string {
  return raw.replace(CONTROL_CHARS_RE, "").trim().slice(0, maxLength);
}

/**
 * Sanitizes a user-supplied display name / label by stripping control characters and HTML tags.
 */
export function sanitizePlainDisplayText(raw: string, maxLength = 120): string {
  return sanitizeTextInput(raw, maxLength).replace(DANGEROUS_HTML_RE, "").replace(/\s+/g, " ").trim();
}

/**
 * Sanitizes search queries: removes control chars, collapses whitespace, caps length to prevent CPU/cache abuse.
 */
export function sanitizeSearchQuery(raw: string, maxLength = 120): string {
  return raw.replace(CONTROL_CHARS_RE, "").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

/**
 * Escapes HTML special characters for safe interpolation if text is ever rendered into HTML strings.
 */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ============================================================================
// Reusable strict primitive schemas
// ============================================================================

export const StrictUuidSchema = z.string().trim().uuid("Must be a valid UUID");

export const StrictSlugOrIdSchema = z
  .string()
  .trim()
  .min(1, "Identifier is required")
  .max(160, "Identifier is too long")
  .regex(/^[a-zA-Z0-9_-]+$/, "Invalid identifier format");

export const StrictEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, "Email address is too long")
  .email("Enter a valid email address");

export const StrictNewPasswordSchema = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(128, "Password must be at most 128 characters")
  .refine((v) => !v.includes("\u0000"), "Password contains invalid characters");

export const StrictLoginPasswordSchema = z
  .string()
  .min(1, "Password is required")
  .max(128, "Password is too long")
  .refine((v) => !v.includes("\u0000"), "Password contains invalid characters");

export const StrictIdentifierSchema = z
  .string()
  .trim()
  .min(3, "Email or phone number is required")
  .max(254, "Identifier is too long")
  .refine((v) => !HAS_CONTROL_CHAR_RE.test(v), "Invalid identifier");

export const StrictFullNameSchema = z
  .string()
  .max(120, "Name is too long")
  .transform((v) => sanitizePlainDisplayText(v, 100));

export const StrictOptionalPhoneSchema = z
  .string()
  .trim()
  .max(25, "Phone number is too long")
  .refine((v) => v === "" || /^[+\d\s()-]{7,25}$/.test(v), "Enter a valid phone number");

export const StrictRequiredUgPhoneSchema = z
  .string()
  .trim()
  .min(9, "Enter a valid Uganda mobile number")
  .max(25, "Phone number is too long")
  .refine((v) => Boolean(normaliseUgPhone(v)), "Enter a valid MTN or Airtel Uganda number, e.g. 0772 123456");

export const StrictDeviceIdSchema = z
  .string()
  .trim()
  .min(4, "Invalid deviceId")
  .max(128, "deviceId is too long")
  .regex(/^[a-zA-Z0-9._:-]+$/, "Invalid deviceId format");

export const StrictDeviceNameSchema = z
  .string()
  .max(120)
  .transform((v) => sanitizePlainDisplayText(v, 100));

export const StrictPlanCodeSchema = z
  .string()
  .trim()
  .min(1, "planCode is required")
  .max(60, "planCode is too long")
  .regex(/^[a-zA-Z0-9_-]+$/, "Invalid planCode format");

export const StrictPromoCodeSchema = z
  .string()
  .trim()
  .min(2, "Enter a promo code")
  .max(40, "Promo code is too long")
  .regex(/^[a-zA-Z0-9_-]+$/, "Promo code contains invalid characters");

export const StrictReferralCodeSchema = z
  .string()
  .trim()
  .min(3, "Invalid referral code")
  .max(32, "Referral code is too long")
  .regex(/^[a-zA-Z0-9_-]+$/, "Referral code contains invalid characters");

export const StrictSearchQuerySchema = z
  .string()
  .max(160, "Search query is too long")
  .transform((v) => sanitizeSearchQuery(v, 120));

// ============================================================================
// Strict endpoint payload schemas (every variant uses .strict() to reject unexpected fields)
// ============================================================================

const DeviceMetaFields = {
  deviceId: StrictDeviceIdSchema.optional(),
  deviceName: StrictDeviceNameSchema.optional(),
  deviceType: z
    .string()
    .max(40)
    .transform((v) => sanitizePlainDisplayText(v, 40))
    .optional(),
};

export const StrictOtpTokenSchema = z
  .string()
  .trim()
  .min(6, "Enter the 6-digit verification code")
  .max(12, "Verification code is too long")
  .regex(/^[a-zA-Z0-9-]+$/, "Verification code contains invalid characters");

export const StrictOtpTypeSchema = z.enum([
  "email",
  "signup",
  "recovery",
  "magiclink",
  "email_change",
]);

export const MobileAuthBodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("login"),
      identifier: StrictIdentifierSchema.optional(),
      email: StrictIdentifierSchema.optional(),
      password: StrictLoginPasswordSchema,
      ...DeviceMetaFields,
    })
    .strict(),
  z
    .object({
      action: z.literal("signup"),
      email: StrictEmailSchema,
      password: StrictNewPasswordSchema,
      fullName: StrictFullNameSchema.optional(),
      phone: StrictOptionalPhoneSchema.optional(),
      referralCode: z.string().trim().max(32).optional(),
      whatsappOptIn: z.boolean().optional(),
      acceptedTerms: z.boolean().optional(),
      ...DeviceMetaFields,
    })
    .strict(),
  z
    .object({
      action: z.literal("refresh"),
      refreshToken: z.string().trim().min(10, "Missing refreshToken").max(4096),
      ...DeviceMetaFields,
    })
    .strict(),
  z
    .object({
      action: z.literal("forgot-password"),
      identifier: StrictIdentifierSchema.optional(),
      email: StrictIdentifierSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("resend-verification"),
      email: StrictEmailSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("verify-otp"),
      email: StrictEmailSchema,
      token: StrictOtpTokenSchema,
      type: StrictOtpTypeSchema.default("email"),
      ...DeviceMetaFields,
    })
    .strict(),
  z
    .object({
      action: z.literal("change-password"),
      currentPassword: StrictLoginPasswordSchema,
      newPassword: StrictNewPasswordSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("logout"),
      ...DeviceMetaFields,
    })
    .strict(),
]);

export const WebAuthBodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("login"),
      identifier: StrictIdentifierSchema.optional(),
      email: StrictIdentifierSchema.optional(),
      password: StrictLoginPasswordSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("signup"),
      email: StrictEmailSchema,
      password: StrictNewPasswordSchema,
      fullName: StrictFullNameSchema.optional(),
      phone: StrictOptionalPhoneSchema.optional(),
      referralCode: z.string().trim().max(32).optional(),
      whatsappOptIn: z.boolean().optional(),
      acceptedTerms: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("forgot-password"),
      identifier: StrictIdentifierSchema.optional(),
      email: StrictIdentifierSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("resend-verification"),
      email: StrictEmailSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("verify-otp"),
      email: StrictEmailSchema,
      token: StrictOtpTokenSchema,
      type: StrictOtpTypeSchema.default("email"),
    })
    .strict(),
  z
    .object({
      action: z.literal("mfa-verify-check"),
      failed: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("refresh"),
      refreshToken: z.string().trim().min(10, "Missing refreshToken").max(4096),
    })
    .strict(),
  z
    .object({
      action: z.literal("change-password"),
      currentPassword: StrictLoginPasswordSchema,
      newPassword: StrictNewPasswordSchema,
    })
    .strict(),
]);

export const MobileAccountBodySchema = z
  .discriminatedUnion("action", [
    z
      .object({
        action: z.literal("update-profile"),
        fullName: StrictFullNameSchema.optional(),
        phone: StrictOptionalPhoneSchema.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("toggle-watchlist"),
        movieId: StrictUuidSchema,
      })
      .strict(),
    z
      .object({
        action: z.literal("save-progress"),
        movieId: StrictUuidSchema.optional(),
        episodeId: StrictUuidSchema.optional(),
        progressSeconds: z.number().finite().min(0).max(86_400).optional(),
        durationSeconds: z.number().finite().min(0).max(86_400).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal("redeem-promo"),
        code: StrictPromoCodeSchema,
      })
      .strict(),
    z
      .object({
        action: z.literal("dismiss-promo-popup"),
      })
      .strict(),
    z
      .object({
        action: z.literal("set-content-preference"),
        contentPreference: z.enum(["translated", "non_translated"]),
      })
      .strict(),
  ])
  .refine((d) => d.action !== "save-progress" || Boolean(d.movieId || d.episodeId), {
    message: "movieId or episodeId is required",
  });

export const MobilePaymentsBodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("initiate"),
      planCode: StrictPlanCodeSchema,
      phone: StrictRequiredUgPhoneSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("status"),
      paymentId: StrictUuidSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("cancel"),
    })
    .strict(),
]);

export const MobileDevicesBodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("register"),
      deviceId: StrictDeviceIdSchema.optional(),
      deviceName: StrictDeviceNameSchema.optional(),
      deviceType: z
        .string()
        .max(40)
        .transform((v) => sanitizePlainDisplayText(v, 40))
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("verify"),
      deviceId: StrictDeviceIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("remove"),
      deviceRecordId: StrictUuidSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("revoke"),
      deviceRecordId: StrictUuidSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("swap-device"),
      deviceSwapToken: z.string().trim().min(16).max(1024),
      deviceRecordId: StrictUuidSchema,
    })
    .strict(),
]);

export const MobileReferralsBodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("validate-code"),
      code: StrictReferralCodeSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("withdraw"),
      amount: z.number().finite().positive().max(100_000_000),
      paymentNetwork: z.enum(["MTN", "AIRTEL", "mtn", "airtel", "MTN Mobile Money", "Airtel Money"]),
      phoneNumber: StrictRequiredUgPhoneSchema,
    })
    .strict(),
]);

export const MobileMediaTargetSchema = z
  .object({
    movieId: StrictSlugOrIdSchema.optional(),
    episodeId: StrictSlugOrIdSchema.optional(),
    forceRefresh: z.boolean().optional(),
  })
  .strict()
  .refine((d) => Boolean(d.movieId || d.episodeId), {
    message: "movieId or episodeId is required",
  });

export const PreviewBeatBodySchema = z
  .object({
    action: z.enum(["start", "tick", "pause"]).optional(),
  })
  .strict();

export const MobileCatalogQuerySchema = z
  .object({
    type: z
      .enum(["home", "movies", "series", "search", "facets", "movie", "series-detail", "plans"])
      .default("home"),
    slug: z
      .string()
      .trim()
      .max(160)
      .regex(/^[a-zA-Z0-9_-]*$/, "Invalid slug format")
      .default(""),
    q: StrictSearchQuerySchema.default(""),
    genre: z
      .string()
      .trim()
      .max(80)
      .regex(/^[a-zA-Z0-9\s_-]*$/, "Invalid genre filter")
      .default(""),
    category: z
      .string()
      .trim()
      .max(80)
      .regex(/^[a-zA-Z0-9\s_-]*$/, "Invalid category filter")
      .default(""),
    vj: z
      .string()
      .trim()
      .max(80)
      .regex(/^[a-zA-Z0-9\s._'-]*$/, "Invalid VJ filter")
      .default(""),
    year: z
      .string()
      .trim()
      .max(8)
      .regex(/^(\d{4})?$/, "Invalid year filter")
      .default(""),
    sort: z
      .enum(["", "category", "newest", "latest", "rating", "popular", "title", "az", "hottest", "foryou"])
      .default(""),
    catalogue: z.enum(["", "translated", "non_translated", "nigeria", "all"]).default(""),
    page: z.coerce.number().int().min(1).max(5000).default(1),
    limit: z.coerce.number().int().min(1).max(120).optional(),
  })
  .strict();

// ============================================================================
// Bounded JSON reader + strict Zod validator
// ============================================================================

export type ParsedBodyResult<T> =
  | { ok: true; data: T }
  | { ok: false; response: Response };

function formatZodIssues(err: z.ZodError): Array<{ field: string; message: string }> {
  return err.issues.slice(0, 6).map((issue) => ({
    field: issue.path.join(".") || "body",
    message:
      issue.code === "unrecognized_keys"
        ? `Unexpected field(s): ${issue.keys.join(", ")}`
        : issue.message,
  }));
}

async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: true }> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, tooLarge: true };
    }
  }

  if (!request.body) {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, tooLarge: true };
    }
    return { ok: true, text };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, tooLarge: true };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder("utf-8", { fatal: false }).decode(merged) };
}

/**
 * Reads a request body with a strict byte cap, parses JSON safely, and validates against a Zod schema.
 * Rejects oversized bodies (413), malformed JSON (400), and unexpected/invalid fields (400).
 */
export async function parseStrictJsonBody<TSchema extends z.ZodTypeAny>(
  request: Request,
  schema: TSchema,
  options?: {
    maxBytes?: number;
    allowEmpty?: boolean;
  },
): Promise<ParsedBodyResult<z.infer<TSchema>>> {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  const raw = await readBoundedText(request, maxBytes);
  if (!raw.ok) {
    return {
      ok: false,
      response: apiErrorResponse(
        `Request payload exceeds the maximum allowed size of ${Math.floor(maxBytes / 1024)} KB.`,
        413,
        "PAYLOAD_TOO_LARGE",
        request,
      ),
    };
  }

  const trimmed = raw.text.trim();
  let parsedJson: unknown;
  if (!trimmed) {
    if (options?.allowEmpty) {
      parsedJson = {};
    } else {
      return {
        ok: false,
        response: apiErrorResponse("Request body cannot be empty.", 400, "INVALID_JSON", request),
      };
    }
  } else {
    try {
      parsedJson = JSON.parse(trimmed);
    } catch {
      return {
        ok: false,
        response: apiErrorResponse("Invalid JSON request body.", 400, "INVALID_JSON", request),
      };
    }
  }

  if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
    return {
      ok: false,
      response: apiErrorResponse("Request body must be a JSON object.", 400, "VALIDATION_ERROR", request),
    };
  }

  const validated = schema.safeParse(parsedJson);
  if (!validated.success) {
    const details = formatZodIssues(validated.error);
    const primaryMessage = details[0]?.message ?? "Invalid request payload.";
    return {
      ok: false,
      response: apiErrorResponse(primaryMessage, 400, "VALIDATION_ERROR", request, undefined, details),
    };
  }

  return { ok: true, data: validated.data };
}

/**
 * Validates URL query parameters against a strict Zod schema, rejecting unexpected or invalid query params.
 */
export function parseStrictQueryParams<TSchema extends z.ZodTypeAny>(
  request: Request,
  schema: TSchema,
): ParsedBodyResult<z.infer<TSchema>> {
  const url = new URL(request.url);
  const rawObj: Record<string, string> = {};
  for (const [k, v] of url.searchParams.entries()) {
    rawObj[k] = v;
  }

  const validated = schema.safeParse(rawObj);
  if (!validated.success) {
    const details = formatZodIssues(validated.error);
    const primaryMessage = details[0]?.message ?? "Invalid query parameters.";
    return {
      ok: false,
      response: apiErrorResponse(primaryMessage, 400, "VALIDATION_ERROR", request, undefined, details),
    };
  }

  return { ok: true, data: validated.data };
}
