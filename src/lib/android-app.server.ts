// Server-only Android App APK storage (Cloudflare R2 with automatic Supabase Storage fallback),
// PostgreSQL/Supabase release repository, download tracking, and analytics.
// SECURITY: Never import this file in client/browser code and never expose R2 or service role secrets.

import crypto from "node:crypto";
import postgres from "postgres";
import {
  ANDROID_APP_PACKAGE_NAME,
  APK_MIME_TYPE,
  buildApkDownloadFilename,
  computeDownloadAnalytics,
  DEFAULT_ANDROID_APP_NAME,
  DEFAULT_INSTALLATION_INSTRUCTIONS,
  detectDownloadPlatform,
  formatFileSize,
  hasValidApkMagicBytes,
  normalizeReleaseDate,
  sanitizeReleaseText,
  validateApkFilename,
  validateApkFileSize,
  validateVersionCode,
  validateVersionName,
  type AndroidApkDownloadRecord,
  type AndroidAppRelease,
  type AndroidDownloadAnalytics,
  type PublicAndroidAppRelease,
} from "./android-app-helpers";
import { catalogCache } from "./cache.server";
import { executeDatabaseSql, getResolvedDatabaseUrl } from "./db.server";
import { getServerEnv } from "./env.server";
import { getClientIpAddress } from "./rate-limit.server";

const SUPABASE_APK_BUCKET = "android-apks";
const LATEST_RELEASE_CACHE_KEY = "public:android-app:latest";

export const ANDROID_APP_SETUP_SQL = `-- Run once in Supabase SQL Editor if DATABASE_URL is not configured for auto-setup:
CREATE TABLE IF NOT EXISTS public.android_app_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_name text NOT NULL DEFAULT 'Movie Stream',
  version_name text NOT NULL,
  version_code integer NOT NULL CHECK (version_code > 0),
  apk_file_url text NOT NULL DEFAULT '',
  apk_storage_path text NOT NULL DEFAULT '',
  apk_storage_provider text NOT NULL DEFAULT 'supabase',
  apk_file_name text NOT NULL DEFAULT '',
  apk_file_size bigint NOT NULL CHECK (apk_file_size > 0),
  release_notes text NOT NULL DEFAULT '',
  release_date date NOT NULL DEFAULT CURRENT_DATE,
  installation_instructions text NOT NULL DEFAULT '',
  is_published boolean NOT NULL DEFAULT false,
  is_latest boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_android_app_releases_pub_latest
  ON public.android_app_releases (is_published, is_latest, version_code DESC);

CREATE TABLE IF NOT EXISTS public.android_apk_downloads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  release_id uuid REFERENCES public.android_app_releases(id) ON DELETE SET NULL,
  version_name text NOT NULL,
  version_code integer NOT NULL DEFAULT 0,
  user_agent text NOT NULL DEFAULT '',
  platform text NOT NULL DEFAULT 'other',
  ip_hash text NOT NULL DEFAULT '',
  downloaded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_android_apk_downloads_time
  ON public.android_apk_downloads (downloaded_at DESC);
CREATE INDEX IF NOT EXISTS idx_android_apk_downloads_release
  ON public.android_apk_downloads (release_id);

ALTER TABLE public.android_app_releases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.android_app_releases FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.android_app_releases TO anon, authenticated;
GRANT ALL ON TABLE public.android_app_releases TO service_role;
DROP POLICY IF EXISTS "Public read published android releases" ON public.android_app_releases;
CREATE POLICY "Public read published android releases"
  ON public.android_app_releases FOR SELECT
  USING (is_published = true OR public.has_role(auth.uid(), 'admin'));

ALTER TABLE public.android_apk_downloads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.android_apk_downloads FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.android_apk_downloads TO authenticated;
GRANT ALL ON TABLE public.android_apk_downloads TO service_role;
DROP POLICY IF EXISTS "Admins read apk downloads" ON public.android_apk_downloads;
CREATE POLICY "Admins read apk downloads"
  ON public.android_apk_downloads FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

INSERT INTO storage.buckets (id, name, public)
VALUES ('android-apks', 'android-apks', false)
ON CONFLICT (id) DO NOTHING;`;

export type R2Config = {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
  publicUrl: string | null;
};

export function getR2Config(
  env: Record<string, string | undefined> = process.env,
): R2Config | null {
  const accountId = getServerEnv("R2_ACCOUNT_ID", env);
  const accessKeyId = getServerEnv("R2_ACCESS_KEY_ID", env);
  const secretAccessKey = getServerEnv("R2_SECRET_ACCESS_KEY", env);
  const bucketName = getServerEnv("R2_BUCKET_NAME", env);
  if (!accountId || !accessKeyId || !secretAccessKey || !bucketName) return null;

  const rawPublic = getServerEnv("R2_PUBLIC_URL", env)?.replace(/\/+$/, "") ?? null;
  let publicUrl: string | null = null;
  if (rawPublic) {
    try {
      const parsed = new URL(/^https:\/\//i.test(rawPublic) ? rawPublic : `https://${rawPublic}`);
      if (parsed.protocol === "https:") {
        publicUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
      }
    } catch {
      publicUrl = null;
    }
  }

  return { accountId, accessKeyId, secretAccessKey, bucketName, publicUrl };
}

export function getActiveApkStorageProvider(): "r2" | "supabase" {
  return getR2Config() ? "r2" : "supabase";
}

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3Path(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
}

/**
 * Generates an AWS Signature Version 4 presigned URL for Cloudflare R2 S3-compatible API
 * without external SDK dependencies. Secrets never leave the server.
 */
export function createR2PresignedUrl(params: {
  config: R2Config;
  method: "PUT" | "GET" | "DELETE" | "HEAD";
  objectKey: string;
  expiresSeconds?: number;
  responseContentDisposition?: string;
  responseContentType?: string;
  now?: Date;
}): string {
  const { config, method, objectKey } = params;
  const expires = Math.max(60, Math.min(3600, Math.floor(params.expiresSeconds ?? 900)));
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";
  const host = `${config.accountId}.r2.cloudflarestorage.com`;
  const canonicalUri = `/${encodeRfc3986(config.bucketName)}/${encodeS3Path(objectKey)}`;
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const queryParams: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${config.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expires)],
    ["X-Amz-SignedHeaders", "host"],
  ];

  if (method === "GET" && params.responseContentDisposition) {
    queryParams.push(["response-content-disposition", params.responseContentDisposition]);
  }
  if (method === "GET" && params.responseContentType) {
    queryParams.push(["response-content-type", params.responseContentType]);
  }

  queryParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const canonicalHeaders = `host:${host}\n`;
  const signedHeaders = "host";
  const payloadHash = "UNSIGNED-PAYLOAD";

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export async function deleteR2Object(objectKey: string): Promise<void> {
  const config = getR2Config();
  if (!config || !objectKey) return;
  try {
    const url = createR2PresignedUrl({
      config,
      method: "DELETE",
      objectKey,
      expiresSeconds: 120,
    });
    await fetch(url, { method: "DELETE", signal: AbortSignal.timeout(8000) });
  } catch (err) {
    console.warn("[AndroidApp] Failed to delete old R2 APK object:", err);
  }
}

// ---------------------------------------------------------------------------
// PostgreSQL / Supabase table access (never touches supabase/migrations/ or drizzle/)
// ---------------------------------------------------------------------------

let _pgClient: ReturnType<typeof postgres> | undefined;
let _pgDisabled = false;
let _schemaReadyPromise: Promise<boolean> | null = null;
let _bucketChecked = false;

function isLocalDbHost(connectionString: string): boolean {
  try {
    const host = new URL(connectionString).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

function getDirectPgClient(): ReturnType<typeof postgres> | null {
  if (_pgDisabled) return null;
  const url = getResolvedDatabaseUrl();
  if (!url) return null;
  if (!_pgClient) {
    _pgClient = postgres(url, {
      prepare: false,
      max: 4,
      idle_timeout: 20,
      connect_timeout: 6,
      ssl: isLocalDbHost(url) ? false : "require",
    });
  }
  return _pgClient;
}

async function disableDirectPgClient(): Promise<void> {
  _pgDisabled = true;
  const client = _pgClient;
  _pgClient = undefined;
  if (client) {
    await client.end({ timeout: 2 }).catch(() => {});
  }
}

/**
 * Checks whether the Android release tables are already reachable via Supabase REST (`supabaseAdmin`).
 * Only falls back to direct PostgreSQL (`DATABASE_URL`) once if the tables are missing in Supabase.
 * If `DATABASE_URL` fails authentication or cannot connect, direct PG is disabled for the process
 * without throwing or logging uncaught database errors, letting Supabase REST handle all requests.
 */
export async function ensureAndroidAppSchema(): Promise<boolean> {
  if (_pgDisabled) return false;

  if (!_schemaReadyPromise) {
    _schemaReadyPromise = (async () => {
      // 1. Prefer Supabase HTTPS REST API whenever tables already exist (avoids dialing DATABASE_URL)
      try {
        const sb = await getUntypedSupabaseAdmin();
        const probe = await sb.from("android_app_releases").select("id").limit(1);
        if (!probe.error) {
          return false;
        }
        if (!isMissingRelationError(probe.error)) {
          return false;
        }
      } catch {
        // Fall through to optional DATABASE_URL bootstrap attempt
      }

      // 2. Tables are missing in Supabase — try a one-time direct PG bootstrap (with IPv4 pooler fallback)
      const res = await executeDatabaseSql(`${ANDROID_APP_SETUP_SQL}\nNOTIFY pgrst, 'reload schema';`);
      if (res.ok) return true;
      await disableDirectPgClient();
      return false;
    })();
  }
  return _schemaReadyPromise;
}

/** Test-only helper to reset cached schema bootstrap state. */
export function _resetAndroidAppSchemaStateForTests(): void {
  _pgDisabled = false;
  _schemaReadyPromise = null;
  _bucketChecked = false;
  const client = _pgClient;
  _pgClient = undefined;
  if (client) {
    void client.end({ timeout: 1 }).catch(() => {});
  }
}

function mapReleaseRow(row: Record<string, unknown>): AndroidAppRelease {
  const rawDate = row["release_date"];
  const releaseDate =
    rawDate instanceof Date
      ? rawDate.toISOString().slice(0, 10)
      : normalizeReleaseDate(String(rawDate ?? ""));

  const rawProvider = String(row["apk_storage_provider"] ?? "supabase");
  const provider: "r2" | "supabase" | "external" =
    rawProvider === "r2" || rawProvider === "supabase" || rawProvider === "external"
      ? rawProvider
      : "supabase";

  const rawAppName = String(row["app_name"] ?? "").trim();
  const normalizedAppName =
    !rawAppName || /^movie\s*room$/i.test(rawAppName) ? DEFAULT_ANDROID_APP_NAME : rawAppName;
  const normalizedNotes = String(row["release_notes"] ?? "").replace(/Movie\s+Room/gi, DEFAULT_ANDROID_APP_NAME);
  const normalizedInstructions =
    (String(row["installation_instructions"] ?? "") || DEFAULT_INSTALLATION_INSTRUCTIONS).replace(
      /Movie\s+Room/gi,
      DEFAULT_ANDROID_APP_NAME,
    );

  return {
    id: String(row["id"] ?? ""),
    app_name: normalizedAppName,
    version_name: String(row["version_name"] ?? ""),
    version_code: Number(row["version_code"] ?? 0),
    apk_file_url: String(row["apk_file_url"] ?? ""),
    apk_storage_path: String(row["apk_storage_path"] ?? ""),
    apk_storage_provider: provider,
    apk_file_name: String(row["apk_file_name"] ?? ""),
    apk_file_size: Number(row["apk_file_size"] ?? 0),
    release_notes: normalizedNotes,
    release_date: releaseDate,
    installation_instructions: normalizedInstructions,
    is_published: Boolean(row["is_published"]),
    is_latest: Boolean(row["is_latest"]),
    created_at:
      row["created_at"] instanceof Date
        ? row["created_at"].toISOString()
        : String(row["created_at"] ?? new Date().toISOString()),
    updated_at:
      row["updated_at"] instanceof Date
        ? row["updated_at"].toISOString()
        : String(row["updated_at"] ?? new Date().toISOString()),
  };
}

function mapDownloadRow(row: Record<string, unknown>): AndroidApkDownloadRecord {
  return {
    id: String(row["id"] ?? ""),
    release_id: row["release_id"] ? String(row["release_id"]) : null,
    version_name: String(row["version_name"] ?? ""),
    version_code: Number(row["version_code"] ?? 0),
    user_agent: String(row["user_agent"] ?? ""),
    platform: String(row["platform"] ?? "other"),
    downloaded_at:
      row["downloaded_at"] instanceof Date
        ? row["downloaded_at"].toISOString()
        : String(row["downloaded_at"] ?? new Date().toISOString()),
  };
}

function isMissingRelationError(err: unknown): boolean {
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  if (code === "PGRST205" || code === "42P01") return true;
  const msg =
    err && typeof err === "object" && "message" in err
      ? String((err as { message?: unknown }).message ?? "")
      : String(err ?? "");
  return (
    msg.includes("does not exist") ||
    msg.includes("Could not find the table") ||
    msg.includes("schema cache") ||
    msg.includes("relation") ||
    msg.includes("42P01") ||
    msg.includes("PGRST205")
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getUntypedSupabaseAdmin(): Promise<any> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

export function invalidateAndroidAppCache(): void {
  catalogCache.invalidate(LATEST_RELEASE_CACHE_KEY);
}

function isMissingStorageBucketError(err: unknown): boolean {
  const msg =
    err && typeof err === "object" && "message" in err
      ? String((err as { message?: unknown }).message ?? "")
      : String(err ?? "");
  const lower = msg.toLowerCase();
  return (
    lower.includes("related resource does not exist") ||
    lower.includes("bucket not found") ||
    lower.includes("nosuchbucket") ||
    lower.includes("not found")
  );
}

/**
 * Ensures the private `android-apks` bucket exists in Supabase Storage.
 * Omits a hard-coded 300 MB `fileSizeLimit` because Supabase Free plans reject
 * bucket creation when `fileSizeLimit` exceeds the project's global limit (50 MB),
 * which previously left the bucket uncreated and caused signed uploads to fail
 * with "The related resource does not exist".
 */
export async function ensureSupabaseApkBucket(
  forceRecheck = false,
): Promise<{ ok: boolean; error?: string }> {
  if (_bucketChecked && !forceRecheck) return { ok: true };
  try {
    const sb = await getUntypedSupabaseAdmin();
    if (!sb?.storage || typeof sb.storage.createBucket !== "function") {
      return {
        ok: false,
        error: "Supabase Storage is not configured. Add Cloudflare R2 credentials (R2_*) or Supabase credentials.",
      };
    }

    if (typeof sb.storage.getBucket === "function") {
      const existing = await sb.storage.getBucket(SUPABASE_APK_BUCKET);
      if (existing?.data && !existing?.error) {
        _bucketChecked = true;
        return { ok: true };
      }
    }

    const { error } = await sb.storage.createBucket(SUPABASE_APK_BUCKET, {
      public: false,
    });
    if (!error) {
      _bucketChecked = true;
      return { ok: true };
    }
    const msg = String(error.message ?? "");
    const lower = msg.toLowerCase();
    if (
      lower.includes("already exists") ||
      lower.includes("duplicate") ||
      msg.includes("409")
    ) {
      _bucketChecked = true;
      return { ok: true };
    }
    return { ok: false, error: msg || "Could not create Supabase storage bucket." };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

export type ApkUploadTarget = {
  provider: "r2" | "supabase";
  uploadUrl: string;
  method: "PUT";
  headers: Record<string, string>;
  storagePath: string;
  publicFileUrl: string;
  sanitizedFileName: string;
  expiresInSeconds: number;
};

/**
 * Generates a direct HTTPS upload target for an `.apk` file.
 * Uses Cloudflare R2 when `R2_*` credentials are configured, otherwise falls back
 * seamlessly to Supabase Storage (`android-apks` bucket).
 */
export async function createApkUploadTargetServer(input: {
  fileName: string;
  fileSize: number;
  versionName: string;
  versionCode: number;
}): Promise<ApkUploadTarget> {
  const fileCheck = validateApkFilename(input.fileName);
  if (!fileCheck.ok) throw new Error(fileCheck.error);
  const sizeCheck = validateApkFileSize(input.fileSize);
  if (!sizeCheck.ok) throw new Error(sizeCheck.error);
  const verNameCheck = validateVersionName(input.versionName);
  if (!verNameCheck.ok) throw new Error(verNameCheck.error);
  const verCodeCheck = validateVersionCode(input.versionCode);
  if (!verCodeCheck.ok) throw new Error(verCodeCheck.error);

  const uniqueTag = crypto.randomBytes(6).toString("hex");
  const cleanFileName = buildApkDownloadFilename(DEFAULT_ANDROID_APP_NAME, verNameCheck.value);
  const storagePath = `releases/v${verNameCheck.value}-code${verCodeCheck.value}/${uniqueTag}-${cleanFileName}`;

  const r2 = getR2Config();
  if (r2) {
    const expiresInSeconds = 900;
    const uploadUrl = createR2PresignedUrl({
      config: r2,
      method: "PUT",
      objectKey: storagePath,
      expiresSeconds: expiresInSeconds,
    });
    const publicFileUrl = r2.publicUrl
      ? `${r2.publicUrl}/${encodeS3Path(storagePath)}`
      : "";
    return {
      provider: "r2",
      uploadUrl,
      method: "PUT",
      headers: {
        "Content-Type": APK_MIME_TYPE,
      },
      storagePath,
      publicFileUrl,
      sanitizedFileName: fileCheck.sanitized,
      expiresInSeconds,
    };
  }

  const bucketCheck = await ensureSupabaseApkBucket();
  if (!bucketCheck.ok) {
    throw new Error(
      `Supabase Storage bucket "${SUPABASE_APK_BUCKET}" is not ready (${bucketCheck.error || "bucket creation failed"}). ` +
        `Create a private bucket named "${SUPABASE_APK_BUCKET}" in Supabase Storage or configure Cloudflare R2 (R2_*).`,
    );
  }

  const sb = await getUntypedSupabaseAdmin();
  if (!sb?.storage?.from) {
    throw new Error(
      "No file storage backend is configured. Set Cloudflare R2 credentials (R2_*) or connect Supabase Storage.",
    );
  }

  let { data, error } = await sb.storage
    .from(SUPABASE_APK_BUCKET)
    .createSignedUploadUrl(storagePath, { upsert: true });

  // If the bucket was removed or not yet visible, re-verify/re-create once and retry
  if (error && isMissingStorageBucketError(error)) {
    _bucketChecked = false;
    const retryBucket = await ensureSupabaseApkBucket(true);
    if (retryBucket.ok) {
      const retryRes = await sb.storage
        .from(SUPABASE_APK_BUCKET)
        .createSignedUploadUrl(storagePath, { upsert: true });
      data = retryRes.data;
      error = retryRes.error;
    }
  }

  if (error || !data?.signedUrl) {
    if (isMissingStorageBucketError(error)) {
      throw new Error(
        `Supabase Storage bucket "${SUPABASE_APK_BUCKET}" does not exist. ` +
          `Create a private bucket named "${SUPABASE_APK_BUCKET}" in Supabase Dashboard → Storage (or run the SQL setup snippet), then retry the upload.`,
      );
    }
    throw new Error(
      error?.message ||
        "Could not generate a secure upload URL from Supabase Storage. Check bucket permissions or configure Cloudflare R2.",
    );
  }

  return {
    provider: "supabase",
    uploadUrl: String(data.signedUrl),
    method: "PUT",
    headers: {
      "Content-Type": APK_MIME_TYPE,
      "x-upsert": "true",
    },
    storagePath,
    publicFileUrl: "",
    sanitizedFileName: fileCheck.sanitized,
    expiresInSeconds: 900,
  };
}

/**
 * Verifies the uploaded APK file in R2 or Supabase Storage by inspecting the first 4 bytes
 * for the ZIP/APK signature (`PK\x03\x04`). Best-effort on providers that reject Range requests.
 */
export async function verifyStoredApkMagicBytes(
  provider: "r2" | "supabase" | "external",
  storagePath: string,
): Promise<{ verified: boolean; reason?: string }> {
  if (!storagePath || provider === "external") return { verified: true };

  try {
    let checkUrl: string | null = null;
    if (provider === "r2") {
      const r2 = getR2Config();
      if (!r2) return { verified: true };
      checkUrl = createR2PresignedUrl({
        config: r2,
        method: "GET",
        objectKey: storagePath,
        expiresSeconds: 120,
      });
    } else if (provider === "supabase") {
      const sb = await getUntypedSupabaseAdmin();
      const { data } = await sb.storage
        .from(SUPABASE_APK_BUCKET)
        .createSignedUrl(storagePath, 120);
      checkUrl = data?.signedUrl ? String(data.signedUrl) : null;
    }

    if (!checkUrl) return { verified: true };

    const res = await fetch(checkUrl, {
      method: "GET",
      headers: { Range: "bytes=0-3" },
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok && res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      return { verified: true };
    }

    const buf = await res.arrayBuffer();
    if (buf.byteLength >= 4 && !hasValidApkMagicBytes(buf)) {
      return {
        verified: false,
        reason: "Uploaded file is not a valid Android APK archive (missing PK/ZIP signature).",
      };
    }
    return { verified: true };
  } catch {
    return { verified: true };
  }
}

async function deleteStoredApkObject(
  provider: "r2" | "supabase" | "external",
  storagePath: string,
): Promise<void> {
  if (!storagePath) return;
  if (provider === "r2") {
    await deleteR2Object(storagePath);
    return;
  }
  if (provider === "supabase") {
    try {
      const sb = await getUntypedSupabaseAdmin();
      await sb.storage?.from(SUPABASE_APK_BUCKET)?.remove([storagePath]);
    } catch (err) {
      console.warn("[AndroidApp] Could not delete Supabase APK object:", err);
    }
  }
}

export type AdminAndroidAppData = {
  releases: AndroidAppRelease[];
  analytics: AndroidDownloadAnalytics;
  storageProvider: "r2" | "supabase";
  r2Configured: boolean;
  schemaReady: boolean;
  setupSql: string | null;
};

export async function listAdminAndroidAppData(): Promise<AdminAndroidAppData> {
  const storageProvider = getActiveApkStorageProvider();
  const r2Configured = storageProvider === "r2";

  const hasPg = await ensureAndroidAppSchema();
  const sql = hasPg ? getDirectPgClient() : null;

  if (sql) {
    const [relRows, dlRows] = await Promise.all([
      sql<Record<string, unknown>[]>`
        SELECT *
        FROM public.android_app_releases
        ORDER BY is_latest DESC, version_code DESC, created_at DESC
      `,
      sql<Record<string, unknown>[]>`
        SELECT id, release_id, version_name, version_code, user_agent, platform, downloaded_at
        FROM public.android_apk_downloads
        ORDER BY downloaded_at DESC
        LIMIT 20000
      `,
    ]);
    const releases = relRows.map(mapReleaseRow);
    const downloads = dlRows.map(mapDownloadRow);
    return {
      releases,
      analytics: computeDownloadAnalytics(downloads, releases),
      storageProvider,
      r2Configured,
      schemaReady: true,
      setupSql: null,
    };
  }

  const sb = await getUntypedSupabaseAdmin();
  const [relRes, dlRes] = await Promise.all([
    sb
      .from("android_app_releases")
      .select("*")
      .order("version_code", { ascending: false }),
    sb
      .from("android_apk_downloads")
      .select("id,release_id,version_name,version_code,user_agent,platform,downloaded_at")
      .order("downloaded_at", { ascending: false })
      .limit(20000),
  ]);

  if (relRes.error && isMissingRelationError(relRes.error)) {
    return {
      releases: [],
      analytics: computeDownloadAnalytics([], []),
      storageProvider,
      r2Configured,
      schemaReady: false,
      setupSql: ANDROID_APP_SETUP_SQL,
    };
  }
  if (relRes.error) {
    throw new Error(relRes.error.message || "Failed to load Android releases");
  }

  const releases: AndroidAppRelease[] = ((relRes.data ?? []) as Record<string, unknown>[])
    .map(mapReleaseRow)
    .sort((a, b) => Number(b.is_latest) - Number(a.is_latest) || b.version_code - a.version_code);
  const downloads: AndroidApkDownloadRecord[] =
    dlRes.error || !Array.isArray(dlRes.data)
      ? []
      : (dlRes.data as Record<string, unknown>[]).map(mapDownloadRow);

  return {
    releases,
    analytics: computeDownloadAnalytics(downloads, releases),
    storageProvider,
    r2Configured,
    schemaReady: true,
    setupSql: null,
  };
}

export async function getLatestPublishedAndroidRelease(): Promise<AndroidAppRelease | null> {
  return catalogCache.getOrLoad<AndroidAppRelease | null>(
    LATEST_RELEASE_CACHE_KEY,
    async () => {
      const hasPg = await ensureAndroidAppSchema();
      const sql = hasPg ? getDirectPgClient() : null;
      if (sql) {
        const rows = await sql<Record<string, unknown>[]>`
          SELECT *
          FROM public.android_app_releases
          WHERE is_published = true
          ORDER BY is_latest DESC, version_code DESC, updated_at DESC
          LIMIT 1
        `;
        return rows[0] ? mapReleaseRow(rows[0]) : null;
      }

      const sb = await getUntypedSupabaseAdmin();
      const { data, error } = await sb
        .from("android_app_releases")
        .select("*")
        .eq("is_published", true)
        .order("version_code", { ascending: false });

      if (error || !Array.isArray(data) || data.length === 0) return null;
      const mapped = (data as Record<string, unknown>[]).map(mapReleaseRow);
      return (
        mapped.find((r) => r.is_latest) ??
        mapped.sort((a, b) => b.version_code - a.version_code)[0] ??
        null
      );
    },
    { ttlMs: 30_000, staleTtlMs: 120_000, allowDistributed: false },
  );
}

export async function getPublishedAndroidReleaseById(id: string): Promise<AndroidAppRelease | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const hasPg = await ensureAndroidAppSchema();
  const sql = hasPg ? getDirectPgClient() : null;
  if (sql) {
    const rows = await sql<Record<string, unknown>[]>`
      SELECT *
      FROM public.android_app_releases
      WHERE id = ${id} AND is_published = true
      LIMIT 1
    `;
    return rows[0] ? mapReleaseRow(rows[0]) : null;
  }

  const sb = await getUntypedSupabaseAdmin();
  const { data, error } = await sb
    .from("android_app_releases")
    .select("*")
    .eq("id", id)
    .eq("is_published", true)
    .maybeSingle();
  if (error || !data) return null;
  return mapReleaseRow(data as Record<string, unknown>);
}

export function toPublicAndroidRelease(
  release: AndroidAppRelease,
  downloadUrl = "/api/app/download",
): PublicAndroidAppRelease {
  return {
    id: release.id,
    packageName: ANDROID_APP_PACKAGE_NAME,
    appName: release.app_name || DEFAULT_ANDROID_APP_NAME,
    versionName: release.version_name,
    versionCode: release.version_code,
    apkFileSize: release.apk_file_size,
    apkFileSizeFormatted: formatFileSize(release.apk_file_size),
    releaseNotes: sanitizeReleaseText(release.release_notes, 4000),
    releaseDate: release.release_date,
    installationInstructions:
      sanitizeReleaseText(release.installation_instructions, 3000) ||
      DEFAULT_INSTALLATION_INSTRUCTIONS,
    downloadUrl,
    updatedAt: release.updated_at,
  };
}

export type SaveAndroidReleaseInput = {
  id?: string | undefined;
  appName?: string | undefined;
  versionName: string;
  versionCode: number;
  releaseDate?: string | undefined;
  releaseNotes?: string | undefined;
  installationInstructions?: string | undefined;
  apkStoragePath?: string | undefined;
  apkStorageProvider?: "r2" | "supabase" | "external" | undefined;
  apkFileUrl?: string | undefined;
  apkFileName?: string | undefined;
  apkFileSize?: number | undefined;
  isPublished?: boolean | undefined;
  isLatest?: boolean | undefined;
};

export async function saveAndroidAppReleaseServer(
  input: SaveAndroidReleaseInput,
): Promise<AndroidAppRelease> {
  const verName = validateVersionName(input.versionName);
  if (!verName.ok) throw new Error(verName.error);
  const verCode = validateVersionCode(input.versionCode);
  if (!verCode.ok) throw new Error(verCode.error);

  const appName = sanitizeReleaseText(input.appName || DEFAULT_ANDROID_APP_NAME, 80) || DEFAULT_ANDROID_APP_NAME;
  const releaseDate = normalizeReleaseDate(input.releaseDate);
  const releaseNotes = sanitizeReleaseText(input.releaseNotes ?? "", 4000);
  const installationInstructions =
    sanitizeReleaseText(input.installationInstructions ?? "", 3000) ||
    DEFAULT_INSTALLATION_INSTRUCTIONS;

  const isPublished = Boolean(input.isPublished);
  // Only published releases can be marked as the latest public release
  const isLatest = isPublished && Boolean(input.isLatest);

  const hasPg = await ensureAndroidAppSchema();
  const sql = hasPg ? getDirectPgClient() : null;
  const sb = sql ? null : await getUntypedSupabaseAdmin();

  // Look up existing record when editing/replacing
  let existing: AndroidAppRelease | null = null;
  if (input.id) {
    if (sql) {
      const rows = await sql<Record<string, unknown>[]>`
        SELECT * FROM public.android_app_releases WHERE id = ${input.id} LIMIT 1
      `;
      if (rows[0]) existing = mapReleaseRow(rows[0]);
    } else {
      const { data } = await sb
        .from("android_app_releases")
        .select("*")
        .eq("id", input.id)
        .maybeSingle();
      if (data) existing = mapReleaseRow(data as Record<string, unknown>);
    }
    if (!existing) throw new Error("Release record not found.");
  }

  const nextStoragePath = input.apkStoragePath?.trim() || existing?.apk_storage_path || "";
  const nextProvider: "r2" | "supabase" | "external" =
    input.apkStorageProvider ?? existing?.apk_storage_provider ?? getActiveApkStorageProvider();
  const nextFileUrl = input.apkFileUrl?.trim() ?? existing?.apk_file_url ?? "";
  const nextFileName = input.apkFileName?.trim() || existing?.apk_file_name || buildApkDownloadFilename(appName, verName.value);
  const nextFileSize = Number(input.apkFileSize ?? existing?.apk_file_size ?? 0);

  if (!nextStoragePath && !nextFileUrl) {
    throw new Error("Please upload an .apk file before saving this release.");
  }
  const sizeCheck = validateApkFileSize(nextFileSize);
  if (!sizeCheck.ok) throw new Error(sizeCheck.error);

  const nameCheck = validateApkFilename(nextFileName);
  if (!nameCheck.ok) throw new Error(nameCheck.error);

  // If a new APK file was uploaded, verify ZIP/APK signature on the server
  const apkChanged = Boolean(input.apkStoragePath && input.apkStoragePath !== existing?.apk_storage_path);
  if (apkChanged) {
    const check = await verifyStoredApkMagicBytes(nextProvider, nextStoragePath);
    if (!check.verified) {
      await deleteStoredApkObject(nextProvider, nextStoragePath);
      throw new Error(check.reason || "Uploaded file is not a valid Android APK.");
    }
  }

  const nowIso = new Date().toISOString();
  let saved: AndroidAppRelease;

  if (sql) {
    if (isLatest) {
      await sql`UPDATE public.android_app_releases SET is_latest = false WHERE is_latest = true`;
    }
    if (existing) {
      const rows = await sql<Record<string, unknown>[]>`
        UPDATE public.android_app_releases
        SET
          app_name = ${appName},
          version_name = ${verName.value},
          version_code = ${verCode.value},
          apk_file_url = ${nextFileUrl},
          apk_storage_path = ${nextStoragePath},
          apk_storage_provider = ${nextProvider},
          apk_file_name = ${nameCheck.sanitized},
          apk_file_size = ${nextFileSize},
          release_notes = ${releaseNotes},
          release_date = ${releaseDate},
          installation_instructions = ${installationInstructions},
          is_published = ${isPublished},
          is_latest = ${isLatest},
          updated_at = ${nowIso}
        WHERE id = ${existing.id}
        RETURNING *
      `;
      saved = mapReleaseRow(rows[0]!);
    } else {
      const id = crypto.randomUUID();
      const rows = await sql<Record<string, unknown>[]>`
        INSERT INTO public.android_app_releases (
          id, app_name, version_name, version_code, apk_file_url, apk_storage_path,
          apk_storage_provider, apk_file_name, apk_file_size, release_notes,
          release_date, installation_instructions, is_published, is_latest, created_at, updated_at
        ) VALUES (
          ${id}, ${appName}, ${verName.value}, ${verCode.value}, ${nextFileUrl}, ${nextStoragePath},
          ${nextProvider}, ${nameCheck.sanitized}, ${nextFileSize}, ${releaseNotes},
          ${releaseDate}, ${installationInstructions}, ${isPublished}, ${isLatest}, ${nowIso}, ${nowIso}
        )
        RETURNING *
      `;
      saved = mapReleaseRow(rows[0]!);
    }
  } else {
    if (isLatest) {
      await sb.from("android_app_releases").update({ is_latest: false }).eq("is_latest", true);
    }
    const payload = {
      app_name: appName,
      version_name: verName.value,
      version_code: verCode.value,
      apk_file_url: nextFileUrl,
      apk_storage_path: nextStoragePath,
      apk_storage_provider: nextProvider,
      apk_file_name: nameCheck.sanitized,
      apk_file_size: nextFileSize,
      release_notes: releaseNotes,
      release_date: releaseDate,
      installation_instructions: installationInstructions,
      is_published: isPublished,
      is_latest: isLatest,
      updated_at: nowIso,
    };

    if (existing) {
      const { data, error } = await sb
        .from("android_app_releases")
        .update(payload)
        .eq("id", existing.id)
        .select("*")
        .single();
      if (error || !data) throw new Error(error?.message || "Failed to update Android release");
      saved = mapReleaseRow(data as Record<string, unknown>);
    } else {
      const { data, error } = await sb
        .from("android_app_releases")
        .insert({ ...payload, created_at: nowIso })
        .select("*")
        .single();
      if (error || !data) throw new Error(error?.message || "Failed to create Android release");
      saved = mapReleaseRow(data as Record<string, unknown>);
    }
  }

  // If replacing an existing APK file, remove the superseded file from object storage
  if (apkChanged && existing?.apk_storage_path) {
    await deleteStoredApkObject(existing.apk_storage_provider, existing.apk_storage_path);
  }

  invalidateAndroidAppCache();
  return saved;
}

export async function togglePublishAndroidReleaseServer(
  id: string,
  isPublished: boolean,
): Promise<AndroidAppRelease> {
  const hasPg = await ensureAndroidAppSchema();
  const sql = hasPg ? getDirectPgClient() : null;
  const nowIso = new Date().toISOString();

  if (sql) {
    const rows = await sql<Record<string, unknown>[]>`
      UPDATE public.android_app_releases
      SET
        is_published = ${isPublished},
        is_latest = CASE WHEN ${isPublished} THEN is_latest ELSE false END,
        updated_at = ${nowIso}
      WHERE id = ${id}
      RETURNING *
    `;
    if (!rows[0]) throw new Error("Release not found.");
    invalidateAndroidAppCache();
    return mapReleaseRow(rows[0]);
  }

  const sb = await getUntypedSupabaseAdmin();
  const patch: Record<string, unknown> = {
    is_published: isPublished,
    updated_at: nowIso,
  };
  if (!isPublished) patch["is_latest"] = false;

  const { data, error } = await sb
    .from("android_app_releases")
    .update(patch)
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) throw new Error(error?.message || "Release not found.");
  invalidateAndroidAppCache();
  return mapReleaseRow(data as Record<string, unknown>);
}

export async function markLatestAndroidReleaseServer(id: string): Promise<AndroidAppRelease> {
  const hasPg = await ensureAndroidAppSchema();
  const sql = hasPg ? getDirectPgClient() : null;
  const nowIso = new Date().toISOString();

  if (sql) {
    const existing = await sql<Record<string, unknown>[]>`
      SELECT * FROM public.android_app_releases WHERE id = ${id} LIMIT 1
    `;
    if (!existing[0]) throw new Error("Release not found.");
    const rel = mapReleaseRow(existing[0]);
    if (!rel.is_published) {
      throw new Error("Publish this APK release before marking it as the latest version.");
    }
    await sql`UPDATE public.android_app_releases SET is_latest = false WHERE is_latest = true`;
    const rows = await sql<Record<string, unknown>[]>`
      UPDATE public.android_app_releases
      SET is_latest = true, updated_at = ${nowIso}
      WHERE id = ${id}
      RETURNING *
    `;
    invalidateAndroidAppCache();
    return mapReleaseRow(rows[0]!);
  }

  const sb = await getUntypedSupabaseAdmin();
  const { data: current } = await sb
    .from("android_app_releases")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (!current) throw new Error("Release not found.");
  if (!current.is_published) {
    throw new Error("Publish this APK release before marking it as the latest version.");
  }
  await sb.from("android_app_releases").update({ is_latest: false }).eq("is_latest", true);
  const { data, error } = await sb
    .from("android_app_releases")
    .update({ is_latest: true, updated_at: nowIso })
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) throw new Error(error?.message || "Could not mark release as latest.");
  invalidateAndroidAppCache();
  return mapReleaseRow(data as Record<string, unknown>);
}

export async function deleteAndroidReleaseServer(id: string): Promise<{ deletedId: string }> {
  const hasPg = await ensureAndroidAppSchema();
  const sql = hasPg ? getDirectPgClient() : null;

  let target: AndroidAppRelease | null = null;
  if (sql) {
    const rows = await sql<Record<string, unknown>[]>`
      DELETE FROM public.android_app_releases WHERE id = ${id} RETURNING *
    `;
    if (rows[0]) target = mapReleaseRow(rows[0]);
  } else {
    const sb = await getUntypedSupabaseAdmin();
    const { data: existing } = await sb
      .from("android_app_releases")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (existing) {
      target = mapReleaseRow(existing as Record<string, unknown>);
      const { error } = await sb.from("android_app_releases").delete().eq("id", id);
      if (error) throw new Error(error.message || "Failed to delete release");
    }
  }

  if (!target) throw new Error("Release not found.");

  if (target.apk_storage_path) {
    await deleteStoredApkObject(target.apk_storage_provider, target.apk_storage_path);
  }

  invalidateAndroidAppCache();
  return { deletedId: target.id };
}

/**
 * Generates a short-lived downloadable HTTPS URL for a published APK release.
 * Never returns a URL for unpublished releases.
 */
export async function resolvePublishedApkDownloadUrl(
  release: AndroidAppRelease,
): Promise<{ downloadUrl: string; filename: string }> {
  if (!release.is_published) {
    throw new Error("This APK release is not published.");
  }
  const filename = buildApkDownloadFilename(release.app_name, release.version_name);

  if (release.apk_storage_provider === "r2" && release.apk_storage_path) {
    const r2 = getR2Config();
    if (r2) {
      const signed = createR2PresignedUrl({
        config: r2,
        method: "GET",
        objectKey: release.apk_storage_path,
        expiresSeconds: 600,
        responseContentDisposition: `attachment; filename="${filename}"`,
        responseContentType: APK_MIME_TYPE,
      });
      return { downloadUrl: signed, filename };
    }
    if (release.apk_file_url && /^https:\/\//i.test(release.apk_file_url)) {
      return { downloadUrl: release.apk_file_url, filename };
    }
  }

  if (release.apk_storage_provider === "supabase" && release.apk_storage_path) {
    const sb = await getUntypedSupabaseAdmin();
    if (sb?.storage?.from) {
      const { data, error } = await sb.storage
        .from(SUPABASE_APK_BUCKET)
        .createSignedUrl(release.apk_storage_path, 600, { download: filename });
      if (!error && data?.signedUrl) {
        return { downloadUrl: String(data.signedUrl), filename };
      }
    }
  }

  if (release.apk_file_url && /^https:\/\//i.test(release.apk_file_url)) {
    return { downloadUrl: release.apk_file_url, filename };
  }

  throw new Error("APK download file is currently unavailable.");
}

function hashClientIp(request: Request): string {
  const rawIp = getClientIpAddress(request);
  if (!rawIp || rawIp === "unknown") return "";
  const salt = getServerEnv("SUPABASE_PROJECT_ID") || "moviestream-apk-dl";
  return crypto.createHash("sha256").update(`${salt}:${rawIp}`).digest("hex").slice(0, 24);
}

/**
 * Logs a confirmed APK download request to `android_apk_downloads` using a privacy-safe IP hash.
 */
export async function recordApkDownloadRequest(
  release: AndroidAppRelease,
  request: Request,
): Promise<void> {
  const userAgent = (request.headers.get("user-agent") ?? "").slice(0, 300);
  const platform = detectDownloadPlatform(userAgent);
  const ipHash = hashClientIp(request);
  const nowIso = new Date().toISOString();

  try {
    const hasPg = await ensureAndroidAppSchema();
    const sql = hasPg ? getDirectPgClient() : null;
    if (sql) {
      await sql`
        INSERT INTO public.android_apk_downloads (
          id, release_id, version_name, version_code, user_agent, platform, ip_hash, downloaded_at
        ) VALUES (
          ${crypto.randomUUID()}, ${release.id}, ${release.version_name}, ${release.version_code},
          ${userAgent}, ${platform}, ${ipHash}, ${nowIso}
        )
      `;
      return;
    }

    const sb = await getUntypedSupabaseAdmin();
    await sb.from("android_apk_downloads").insert({
      release_id: release.id,
      version_name: release.version_name,
      version_code: release.version_code,
      user_agent: userAgent,
      platform,
      ip_hash: ipHash,
      downloaded_at: nowIso,
    });
  } catch (err) {
    // Download tracking failure must never block users from downloading the APK
    console.warn("[AndroidApp] Could not record APK download event:", err);
  }
}
