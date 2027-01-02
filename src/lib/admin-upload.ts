import { supabase } from "@/integrations/supabase/client";
import { optimizeMp4FileForFastStart } from "./mp4-faststart";

// Unique UUID filenames are immutable; 1-year Cache-Control enables Supabase Smart CDN / Cloudflare edge caching
const IMMUTABLE_STORAGE_CACHE_CONTROL = "31536000";

function key(file: File) {
  const ext = file.name.split(".").pop()?.toLowerCase() || "bin";
  return `${Date.now()}-${crypto.randomUUID()}.${ext}`;
}

function formatAdminStorageError(err: { message?: string | undefined; statusCode?: string | number | undefined }): Error {
  const msg = err.message ?? "Upload failed";
  if (/row-level security|permission denied|not authorized|unauthorized/i.test(msg)) {
    return new Error(
      "Upload requires an active Admin 2FA session. Enable or verify your authenticator app in the Admin sidebar, then try again.",
    );
  }
  return new Error(msg);
}

/** Upload artwork with immutable CDN caching and return a long-lived URL usable in <img>. */
export async function uploadArtwork(file: File) {
  const path = key(file);
  const { error } = await supabase.storage.from("artwork").upload(path, file, {
    contentType: file.type || "image/jpeg",
    cacheControl: IMMUTABLE_STORAGE_CACHE_CONTROL,
    upsert: false,
  });
  if (error) throw formatAdminStorageError(error);
  const { data, error: e2 } = await supabase.storage.from("artwork").createSignedUrl(path, 60 * 60 * 24 * 365 * 10);
  if (e2 || !data) throw e2 ?? new Error("Could not create image URL");
  return data.signedUrl;
}

/**
 * Upload a video to private Supabase Storage with automatic MP4 Fast Start (`moov`-before-`mdat`)
 * optimization and 1-year immutable `Cache-Control` headers for edge Range-request caching.
 * Returns the storage path (served later via server-authorized coalesced signed URLs).
 */
export async function uploadVideo(file: File, onProgress?: (pct: number) => void) {
  const path = key(file);
  onProgress?.(5);

  let uploadFile = file;
  try {
    const result = await optimizeMp4FileForFastStart(file);
    uploadFile = result.file;
  } catch {
    // Non-fatal: fall back to original file if browser cannot inspect/relocate MP4 boxes
    uploadFile = file;
  }

  onProgress?.(15);
  const { error } = await supabase.storage.from("videos").upload(path, uploadFile, {
    contentType: uploadFile.type || "video/mp4",
    cacheControl: IMMUTABLE_STORAGE_CACHE_CONTROL,
    upsert: false,
  });
  if (error) throw formatAdminStorageError(error);
  onProgress?.(100);
  return path;
}

export function slugify(s: string) {
  return s.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 80);
}
