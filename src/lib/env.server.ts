// Unified server-only environment variable loader and origin resolver.
// Works seamlessly across local development (.env.local / .env), Google AI Studio Secrets,
// Node production servers, Vercel Functions, and Cloudflare Workers.
// SECURITY: Never import this module in client/browser code and never log secret values.
import fs from "node:fs";
import path from "node:path";

let localEnvHydrated = false;

function parseEnvFile(raw: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/i.test(key)) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

/**
 * Loads `.env.local` and `.env` into `process.env` for local Node development
 * without ever overwriting variables already provided by the hosting platform
 * (Google AI Studio Secrets, Vercel, Cloudflare, Docker, or shell).
 */
export function ensureLocalEnvLoaded(cwd: string = typeof process !== "undefined" && typeof process.cwd === "function" ? process.cwd() : ""): void {
  if (localEnvHydrated) return;
  if (typeof process === "undefined" || !process.env) return;
  if (process.env["VITEST"]) return;

  localEnvHydrated = true;
  if (!cwd) return;

  // `.env.local` takes precedence over `.env`, and existing `process.env` beats both.
  for (const file of [".env.local", ".env"]) {
    try {
      const fullPath = path.resolve(cwd, file);
      if (!fs.existsSync(fullPath)) continue;
      const entries = parseEnvFile(fs.readFileSync(fullPath, "utf8"));
      for (const [key, value] of Object.entries(entries)) {
        const current = process.env[key]?.trim();
        if (!current && value.trim()) {
          process.env[key] = value;
        }
      }
    } catch {
      // Edge/serverless runtimes (Vercel Edge, Cloudflare Workers) may not allow fs reads; ignore.
    }
  }
}

/**
 * Bridges edge/worker `env` bindings (e.g. Cloudflare Workers `fetch(request, env, ctx)`)
 * into `process.env` when not already set.
 */
export function hydrateRuntimeEnv(bindingEnv: unknown): void {
  if (!bindingEnv || typeof bindingEnv !== "object") return;
  if (typeof process === "undefined" || !process.env) return;
  for (const [key, value] of Object.entries(bindingEnv as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed && !process.env[key]?.trim()) {
      process.env[key] = trimmed;
    }
  }
}

/**
 * Reads a trimmed server-side environment variable.
 * Automatically hydrates `.env.local` / `.env` in local Node dev while always
 * prioritizing platform-injected `process.env` values.
 */
export function getServerEnv(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (env === process.env) {
    ensureLocalEnvLoaded();
  }
  let value = env[name]?.trim();
  if (
    value &&
    ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value ? value : undefined;
}

let cachedLocalEnvEntries: Record<string, string> | null = null;

/**
 * Reads a value directly from `.env.local` in local dev/preview (returns `undefined` in tests
 * and in production deployments where `.env.local` is not deployed).
 */
export function readLocalEnvValue(name: string): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  if (process.env["VITEST"]) return undefined;
  if (cachedLocalEnvEntries === null) {
    cachedLocalEnvEntries = {};
    try {
      const cwd = typeof process.cwd === "function" ? process.cwd() : "";
      if (cwd) {
        const fullPath = path.resolve(cwd, ".env.local");
        if (fs.existsSync(fullPath)) {
          cachedLocalEnvEntries = parseEnvFile(fs.readFileSync(fullPath, "utf8"));
        }
      }
    } catch {
      cachedLocalEnvEntries = {};
    }
  }
  const value = cachedLocalEnvEntries[name]?.trim();
  return value ? value : undefined;
}

function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h.endsWith(".local")
  );
}

function normalizeOriginCandidate(raw: string | undefined): string | null {
  const trimmed = raw?.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

const BUILTIN_TRUSTED_SITE_DOMAINS = ["moviestream.uk", "moviestream.ug"] as const;

function parseAllowedHostPatterns(env: Record<string, string | undefined>): string[] {
  const patterns: string[] = [...BUILTIN_TRUSTED_SITE_DOMAINS];
  const rawCors = getServerEnv("CORS_ALLOWED_ORIGINS", env);
  if (rawCors) {
    for (const part of rawCors.split(",")) {
      const normalized = normalizeOriginCandidate(part);
      if (!normalized) continue;
      try {
        patterns.push(new URL(normalized).hostname.toLowerCase());
      } catch {
        // ignore invalid origin entry
      }
    }
  }
  return patterns;
}

function isAllowedSiteHostname(hostname: string, env: Record<string, string | undefined>): boolean {
  const host = hostname.toLowerCase();
  const allowed = parseAllowedHostPatterns(env);
  return allowed.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function extractRequestOriginCandidate(request: Request): string | null {
  try {
    const forwardedHost = request.headers
      .get("x-forwarded-host")
      ?.split(",")[0]
      ?.trim()
      ?.replace(/^https?:\/\//i, "");
    const hostHeader = request.headers.get("host")?.split(",")[0]?.trim();
    const rawHost = forwardedHost || hostHeader;
    if (rawHost && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(rawHost)) {
      const hostOnly = rawHost.split(":")[0] ?? rawHost;
      const rawProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
      const proto = isLocalHostname(hostOnly)
        ? rawProto === "https"
          ? "https"
          : "http"
        : "https";
      const normalizedHost =
        proto === "https" && rawHost.endsWith(":80") ? hostOnly : rawHost;
      const candidate = normalizeOriginCandidate(`${proto}://${normalizedHost}`);
      if (candidate && !isLocalHostname(new URL(candidate).hostname)) {
        return candidate;
      }
    }
    const reqOrigin = normalizeOriginCandidate(request.url);
    if (reqOrigin && !isLocalHostname(new URL(reqOrigin).hostname)) {
      return reqOrigin;
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Resolves the canonical public origin for webhooks (MarzPay), auth email redirects,
 * and absolute mobile API asset URLs across local dev, AI Studio, Vercel, and Cloudflare.
 */
export function getPublicSiteOrigin(
  request?: Request,
  env: Record<string, string | undefined> = process.env,
): string {
  const explicitOrigin = normalizeOriginCandidate(getServerEnv("PUBLIC_SITE_URL", env));
  if (explicitOrigin) {
    const explicitHost = new URL(explicitOrigin).hostname;
    // Do not allow an accidentally copied localhost PUBLIC_SITE_URL to override a real deployed host
    if (!isLocalHostname(explicitHost)) {
      return explicitOrigin;
    }
  }

  const isProd = env["NODE_ENV"] === "production";

  if (request) {
    const candidate = extractRequestOriginCandidate(request);
    if (candidate) {
      if (!isProd || isAllowedSiteHostname(new URL(candidate).hostname, env)) {
        return candidate;
      }
    }
  }

  const vercelProd = normalizeOriginCandidate(getServerEnv("VERCEL_PROJECT_PRODUCTION_URL", env));
  if (vercelProd) return vercelProd;

  const vercelUrl = normalizeOriginCandidate(getServerEnv("VERCEL_URL", env));
  if (vercelUrl) return vercelUrl;

  if (explicitOrigin) return explicitOrigin;

  if (request && !isProd) {
    const reqOrigin = normalizeOriginCandidate(request.url);
    if (reqOrigin) return reqOrigin;
  }

  return "http://localhost:3000";
}

/**
 * Resolves a trusted public origin suitable for outbound email links (password reset,
 * email verification, admin MFA recovery). Never returns a broken localhost URL in production:
 * logs an error and returns `null` when neither `PUBLIC_SITE_URL`, Vercel host env vars,
 * nor an allow-listed request host are available.
 */
export function resolveTrustedEmailSiteOrigin(
  request?: Request,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const origin = getPublicSiteOrigin(request, env);
  if (env["NODE_ENV"] === "production") {
    try {
      if (isLocalHostname(new URL(origin).hostname)) {
        console.error(
          "[auth-email] Cannot build outbound email link because PUBLIC_SITE_URL is not configured and the request host is not in the allowed site origins list.",
        );
        return null;
      }
    } catch {
      console.error("[auth-email] Invalid site origin resolved; skipping outbound email link.");
      return null;
    }
  }
  return origin;
}

export const EXPECTED_ENV_VARS = [
  "SUPABASE_PROJECT_ID",
  "SUPABASE_URL",
  "SUPABASE_PUBLISHABLE_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "VITE_SUPABASE_PROJECT_ID",
  "VITE_SUPABASE_URL",
  "VITE_SUPABASE_PUBLISHABLE_KEY",
  "DATABASE_URL",
  "YOCINEMA_API_KEY",
  "YOCINEMA_API_BASE_URL",
  "MARZPAY_API_KEY",
  "MARZPAY_API_SECRET",
  "MUNOWATCH_API_BASE_URL",
  "MUNOWATCH_API_KEY",
  "MUNOWATCH_SYNC_INTERVAL_MINUTES",
  "BUNNY_CDN_URL",
  "BUNNY_STREAM_LIBRARY_ID",
  "BUNNY_STREAM_API_KEY",
  "BUNNY_STREAM_CDN_HOSTNAME",
  "BUNNY_STREAM_TOKEN_AUTH_KEY",
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET_NAME",
  "R2_PUBLIC_URL",
  "PUBLIC_SITE_URL",
  "CRON_SECRET",
  "REQUIRE_ADMIN_MFA",
  "REAWAP_API_BASE_URL",
  "REAWAP_API_KEY",
] as const;

export type ExpectedEnvVar = (typeof EXPECTED_ENV_VARS)[number];

/**
 * Server-only secret environment variables that MUST NEVER appear in client bundles,
 * API responses, or server logs.
 */
export const SENSITIVE_SERVER_ENV_VARS = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "DATABASE_URL",
  "YOCINEMA_API_KEY",
  "MARZPAY_API_KEY",
  "MARZPAY_API_SECRET",
  "MARZPAY_WEBHOOK_SECRET",
  "BUNNY_STREAM_API_KEY",
  "BUNNY_STREAM_TOKEN_AUTH_KEY",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "CRON_SECRET",
  "CRON_SECRET_PREVIOUS",
  "UPSTASH_REDIS_REST_TOKEN",
  "MUNOWATCH_API_KEY",
  "LOCAL_AUTH_SECRET",
  "REAWAP_API_KEY",
] as const;

export class MissingServerEnvError extends Error {
  readonly missingVars: readonly string[];

  constructor(missingVars: string[]) {
    const safeList = missingVars.filter((v) => /^[A-Z0-9_]+$/i.test(v));
    super(
      safeList.length === 1
        ? `Required server environment variable is not configured: ${safeList[0]}`
        : `Required server environment variables are not configured: ${safeList.join(", ")}`,
    );
    this.name = "MissingServerEnvError";
    this.missingVars = safeList;
  }
}

/**
 * Reads a required server-side environment variable or throws a safe MissingServerEnvError
 * that names only the missing variable and never leaks any secret values.
 */
export function requireServerEnv(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const value = getServerEnv(name, env);
  if (!value) {
    throw new MissingServerEnvError([name]);
  }
  return value;
}

/**
 * Asserts that all listed server-side environment variables are present and non-empty.
 */
export function assertRequiredServerEnv(
  names: readonly string[],
  env: Record<string, string | undefined> = process.env,
): void {
  const missing: string[] = [];
  for (const name of names) {
    if (!getServerEnv(name, env)) {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    throw new MissingServerEnvError(missing);
  }
}

function looksLikePrivilegedSupabaseKey(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^sb_secret_/i.test(trimmed)) return true;
  const parts = trimmed.split(".");
  if (parts.length === 3 && parts[1]) {
    try {
      const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
      const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as {
        role?: unknown;
      };
      if (payload.role === "service_role") return true;
    } catch {
      // not a JWT
    }
  }
  return false;
}

/**
 * Verifies that no `VITE_*` client-exposed environment variable contains a server secret
 * or privileged Supabase service-role key. Throws a safe error naming only the offending key.
 */
export function assertNoClientSecretLeak(
  env: Record<string, string | undefined> = process.env,
): void {
  if (env === process.env) {
    ensureLocalEnvLoaded();
  }
  const secretValues = new Set<string>();
  for (const key of SENSITIVE_SERVER_ENV_VARS) {
    const val = env[key]?.trim();
    if (val && val.length >= 12) {
      secretValues.add(val);
    }
  }

  for (const [key, rawVal] of Object.entries(env)) {
    if (!key.startsWith("VITE_")) continue;
    const val = rawVal?.trim();
    if (!val) continue;
    if (looksLikePrivilegedSupabaseKey(val)) {
      throw new Error(
        `Security misconfiguration: client-exposed variable ${key} contains a privileged secret key. Move it to server-only environment variables.`,
      );
    }
    if (secretValues.has(val)) {
      throw new Error(
        `Security misconfiguration: client-exposed variable ${key} mirrors a server-only secret. Remove the secret from client variables.`,
      );
    }
  }
}

const TOKEN_PATTERNS: Array<{ re: RegExp; replace: string }> = [
  { re: /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, replace: "Bearer [REDACTED]" },
  { re: /Basic\s+[A-Za-z0-9+/]+=*/gi, replace: "Basic [REDACTED]" },
  { re: /\bsb_secret_[A-Za-z0-9_-]+/g, replace: "[REDACTED_SECRET_KEY]" },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: "[REDACTED_JWT]" },
  { re: /postgres(?:ql)?:\/\/[^/\s@]+@/gi, replace: "postgresql://[REDACTED]@" },
  { re: /([?&](?:token|api_key|apikey|key|secret|password|access_token|refresh_token)=)[^&\s]+/gi, replace: "$1[REDACTED]" },
];

/**
 * Redacts configured server secrets, JWTs, auth headers, and DB credentials from any text
 * before writing logs or returning error messages.
 */
export function redactSecretsFromText(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!text) return text;
  let output = text;

  for (const key of SENSITIVE_SERVER_ENV_VARS) {
    const secret = env[key]?.trim();
    if (secret && secret.length >= 8 && output.includes(secret)) {
      output = output.split(secret).join("[REDACTED]");
    }
  }

  for (const { re, replace } of TOKEN_PATTERNS) {
    output = output.replace(re, replace);
  }

  return output;
}

/**
 * Produces a safe, redacted error message suitable for server logs or API error responses.
 */
export function sanitizeServerError(
  error: unknown,
  fallback = "An internal server error occurred.",
  env: Record<string, string | undefined> = process.env,
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : error &&
            typeof error === "object" &&
            typeof (error as { message?: unknown }).message === "string"
          ? (error as { message: string }).message
          : fallback;
  const cleaned = redactSecretsFromText(raw, env).trim();
  return cleaned || fallback;
}

/**
 * Reads and normalizes the optional `BUNNY_CDN_URL` Pull Zone origin on the server.
 * Returns a strict `https://<hostname>` origin or `null` when unset/invalid.
 */
export function getBunnyCdnOriginServer(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = getServerEnv("BUNNY_CDN_URL", env);
  if (!raw) return null;
  const cleaned = raw.replace(/\/+$/, "");
  if (/^[a-z][a-z0-9+.-]*:/i.test(cleaned) && !/^https:\/\//i.test(cleaned)) {
    return null;
  }
  const candidate = /^https:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      !host.includes(".") ||
      isLocalHostname(host) ||
      host.startsWith("169.254.") ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^vz-[a-z0-9-]+\.b-cdn\.net$/i.test(host)
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Returns true when Cloudflare Image Resizing (`/cdn-cgi/image/...`) is explicitly enabled
 * via `CLOUDFLARE_IMAGE_RESIZING=true` (or `1`) on a Cloudflare-proxied deployment.
 */
export function isCloudflareImageResizingEnabledServer(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = (
    getServerEnv("CLOUDFLARE_IMAGE_RESIZING", env) ??
    getServerEnv("VITE_CLOUDFLARE_IMAGE_RESIZING", env) ??
    ""
  ).toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * Returns strictly boolean configuration presence per expected variable name.
 * NEVER exposes or returns secret values.
 */
export function getEnvPresenceSummary(
  env: Record<string, string | undefined> = process.env,
): Record<ExpectedEnvVar, boolean> {
  if (env === process.env) {
    ensureLocalEnvLoaded();
  }
  const summary = {} as Record<ExpectedEnvVar, boolean>;
  for (const key of EXPECTED_ENV_VARS) {
    summary[key] = Boolean(env[key]?.trim());
  }
  return summary;
}

/** Test-only helper to reset the one-time hydration flag. */
export function _resetLocalEnvCacheForTests(): void {
  localEnvHydrated = false;
}
