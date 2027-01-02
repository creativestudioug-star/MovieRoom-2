// Server-only MarzPay client. Credentials come from secrets and never reach the browser.
import crypto from "node:crypto";
import type { Json } from "@/integrations/supabase/types";
import { getServerEnv } from "./env.server";

const DEFAULT_BASE = "https://wallet.wearemarz.com/api/v1";

function marzpayBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const configured = getServerEnv("MARZPAY_API_BASE", env);
  if (!configured) return DEFAULT_BASE;
  try {
    const parsed = new URL(configured);
    if (parsed.protocol !== "https:") return DEFAULT_BASE;
    return configured.replace(/\/+$/, "");
  } catch {
    return DEFAULT_BASE;
  }
}

export class MarzPayError extends Error {
  readonly status: number;
  readonly raw: Json | null;
  readonly fieldErrors: Record<string, string[]>;

  constructor(
    message: string,
    opts: { status: number; raw?: Json | null; fieldErrors?: Record<string, string[]> },
  ) {
    super(message);
    this.name = "MarzPayError";
    this.status = opts.status;
    this.raw = opts.raw ?? null;
    this.fieldErrors = opts.fieldErrors ?? {};
  }
}

/**
 * Returns true only when MarzPay definitively rejected the collect request before charging
 * (400/401/403/404/422). Timeouts, 408/429, 5xx, network errors, and post-request errors
 * are uncertain and must keep the payment pending for webhook/reconcile verification.
 */
export function isDefinitiveMarzPayRejection(err: unknown): boolean {
  if (!(err instanceof MarzPayError)) return false;
  return err.status === 400 || err.status === 401 || err.status === 403 || err.status === 404 || err.status === 422;
}

function authHeader() {
  const key = getServerEnv("MARZPAY_API_KEY");
  const secret = getServerEnv("MARZPAY_API_SECRET");
  if (!key || !secret) throw new Error("Payments are not configured yet. Please try again later.");
  const encoded =
    typeof Buffer !== "undefined"
      ? Buffer.from(`${key}:${secret}`, "utf8").toString("base64")
      : btoa(`${key}:${secret}`);
  return `Basic ${encoded}`;
}

export function marzpayConfigured() {
  return !!getServerEnv("MARZPAY_API_KEY") && !!getServerEnv("MARZPAY_API_SECRET");
}

export type WebhookSignatureResult =
  | { ok: true; verified: boolean; eventKeyHint: string | null }
  | { ok: false; reason: string };

const WEBHOOK_TIMESTAMP_SKEW_SECONDS = 300; // 5-minute replay window

function safeHexOrBase64Equal(receivedRaw: string, expectedHex: string): boolean {
  const cleaned = receivedRaw.trim().replace(/^sha256=/i, "");
  if (!cleaned) return false;
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  const recvLowerBuf = Buffer.from(cleaned.toLowerCase(), "utf8");
  if (recvLowerBuf.length === expectedBuf.length && crypto.timingSafeEqual(recvLowerBuf, expectedBuf)) {
    return true;
  }
  const expectedB64 = Buffer.from(expectedHex, "hex").toString("base64");
  const expectedB64Buf = Buffer.from(expectedB64, "utf8");
  const recvBuf = Buffer.from(cleaned, "utf8");
  return recvBuf.length === expectedB64Buf.length && crypto.timingSafeEqual(recvBuf, expectedB64Buf);
}

/**
 * Parses MarzPay's official `X-MarzPay-Signature: t={timestamp},v1={hmac_sha256_hex}`
 * header format as well as legacy raw hex / `sha256=<hex>` values.
 */
function parseMarzPaySignatureHeader(headerValue: string): {
  embeddedTimestamp: string | null;
  v1Signatures: string[];
  rawCandidate: string;
} {
  const trimmed = headerValue.trim();
  let embeddedTimestamp: string | null = null;
  const v1Signatures: string[] = [];

  if (trimmed.includes("=")) {
    for (const part of trimmed.split(",")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (!v) continue;
      if (k === "t" && !embeddedTimestamp) {
        embeddedTimestamp = v;
      } else if (k === "v1" || k === "sha256") {
        v1Signatures.push(v);
      }
    }
  }

  return {
    embeddedTimestamp,
    v1Signatures,
    rawCandidate: trimmed,
  };
}

/**
 * Cryptographically verifies an incoming MarzPay webhook HMAC-SHA256 signature and replay
 * timestamp window.
 *
 * Official MarzPay format:
 *   - `X-MarzPay-Timestamp`: Unix seconds
 *   - `X-MarzPay-Signature`: `t={timestamp},v1={hmac_sha256_hex}`
 *   - Signed string: `{timestamp}.{raw_json_body}`
 *
 * Behavior:
 * - When `MARZPAY_WEBHOOK_SECRET` is configured, a valid signature is strictly required.
 * - When `MARZPAY_WEBHOOK_SECRET` is NOT configured, we never reject a webhook with 401
 *   against the unrelated `MARZPAY_API_SECRET` (since MarzPay signs webhooks with its own
 *   `whsec_...` dashboard secret). Instead, we return `{ ok: true, verified: false }` so the
 *   handler authoritatively re-verifies the transaction via MarzPay's REST API before settling.
 */
export function verifyMarzPayWebhookSignature(
  rawBody: string,
  headers: Headers,
  env: Record<string, string | undefined> = process.env,
): WebhookSignatureResult {
  const explicitSecret = getServerEnv("MARZPAY_WEBHOOK_SECRET", env);

  const signatureHeader =
    headers.get("x-marzpay-signature") ??
    headers.get("x-webhook-signature") ??
    headers.get("x-signature") ??
    "";
  const timestampHeader =
    headers.get("x-marzpay-timestamp") ?? headers.get("x-webhook-timestamp") ?? "";
  const eventIdHeader =
    headers.get("x-marzpay-event-id") ?? headers.get("x-webhook-id") ?? headers.get("idempotency-key");

  if (!explicitSecret) {
    // Signing is optional in MarzPay (dashboard whsec_... secret). Never trust the body directly,
    // but allow the handler to trigger an authoritative MarzPay REST API status check.
    return { ok: true, verified: false, eventKeyHint: eventIdHeader?.trim() || null };
  }

  if (!signatureHeader.trim()) {
    return { ok: false, reason: "Missing webhook signature header." };
  }

  const parsedSig = parseMarzPaySignatureHeader(signatureHeader);
  const candidates =
    parsedSig.v1Signatures.length > 0 ? parsedSig.v1Signatures : [parsedSig.rawCandidate];
  const effectiveTimestamp = timestampHeader.trim() || parsedSig.embeddedTimestamp || "";

  if (effectiveTimestamp) {
    const tsSec = Number.parseInt(effectiveTimestamp, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !Number.isFinite(tsSec) ||
      String(tsSec) !== effectiveTimestamp ||
      Math.abs(nowSec - tsSec) > WEBHOOK_TIMESTAMP_SKEW_SECONDS
    ) {
      return { ok: false, reason: "Webhook timestamp outside allowed replay window." };
    }

    // Official MarzPay format: HMAC-SHA256(secret, `${timestamp}.${rawBody}`)
    const signedPayload = `${effectiveTimestamp}.${rawBody}`;
    const tsExpected = crypto
      .createHmac("sha256", explicitSecret)
      .update(signedPayload, "utf8")
      .digest("hex");
    if (candidates.some((cand) => safeHexOrBase64Equal(cand, tsExpected))) {
      return { ok: true, verified: true, eventKeyHint: eventIdHeader?.trim() || null };
    }
    return { ok: false, reason: "Invalid webhook signature." };
  }

  // Legacy direct-body signature without timestamp: HMAC-SHA256(secret, rawBody).
  // Accept to avoid dropping legitimate webhooks, but return verified: false so the handler
  // always re-verifies against the MarzPay REST API + payment_webhook_events dedupe before settling.
  const bodyExpected = crypto
    .createHmac("sha256", explicitSecret)
    .update(rawBody, "utf8")
    .digest("hex");
  if (candidates.some((cand) => safeHexOrBase64Equal(cand, bodyExpected))) {
    return { ok: true, verified: false, eventKeyHint: eventIdHeader?.trim() || null };
  }

  return { ok: false, reason: "Invalid webhook signature." };
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const match172 = /^172\.(\d+)\./.exec(h);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

/**
 * Validates that a MarzPay callback_url is a public HTTPS URL under 255 characters.
 * Returns undefined if invalid/local so the optional callback_url is safely omitted
 * (payment completion still works via direct server polling against MarzPay).
 */
export function sanitizeMarzCallbackUrl(rawUrl?: string | null): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed || trimmed.length > 255) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return undefined;
    if (!parsed.hostname || !parsed.hostname.includes(".")) return undefined;
    if (isPrivateOrLocalHost(parsed.hostname)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function extractFieldErrors(json: Record<string, unknown>): Record<string, string[]> {
  const dataObj =
    json["data"] && typeof json["data"] === "object" && !Array.isArray(json["data"])
      ? (json["data"] as Record<string, unknown>)
      : undefined;
  const candidate =
    json["errors"] ??
    dataObj?.["errors"] ??
    json["validation_errors"] ??
    dataObj?.["validation_errors"] ??
    json["details"] ??
    dataObj?.["details"] ??
    json["error"] ??
    dataObj?.["error"];

  if (!candidate) return {};

  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    return trimmed ? { detail: [trimmed] } : {};
  }

  if (Array.isArray(candidate)) {
    const msgs = candidate.map((v) => String(v).trim()).filter(Boolean);
    return msgs.length ? { detail: msgs } : {};
  }

  if (typeof candidate !== "object") return {};

  const out: Record<string, string[]> = {};
  for (const [field, value] of Object.entries(candidate as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      const msgs = value.map((v) => String(v).trim()).filter(Boolean);
      if (msgs.length) out[field] = msgs;
    } else if (typeof value === "string" && value.trim()) {
      out[field] = [value.trim()];
    }
  }
  return out;
}

function formatMarzPayMessage(
  json: Record<string, unknown>,
  status: number,
  fieldErrors: Record<string, string[]>,
): string {
  const dataObj =
    json["data"] && typeof json["data"] === "object" && !Array.isArray(json["data"])
      ? (json["data"] as Record<string, unknown>)
      : undefined;
  const baseMessage =
    (typeof json["message"] === "string" && json["message"].trim()) ||
    (typeof dataObj?.["message"] === "string" && dataObj["message"].trim()) ||
    `MarzPay request failed (${status})`;
  const entries = Object.entries(fieldErrors);
  if (entries.length === 0) return baseMessage;
  const details = entries
    .map(([field, msgs]) =>
      field === "detail" ? msgs.join(", ") : `${field.replace(/_/g, " ")}: ${msgs.join(", ")}`,
    )
    .join("; ");
  return `${baseMessage} (${details})`;
}

const NON_CALLBACK_FIELDS = new Set(["phone", "phone_number", "amount", "reference", "country", "currency"]);

function shouldRetryWithoutCallback(
  status: number,
  json: Record<string, unknown>,
  message: string,
  fieldErrors: Record<string, string[]>,
): boolean {
  const isErrorEnvelope = json["status"] === "error" || json["success"] === false;
  if (status !== 400 && status !== 422 && !isErrorEnvelope) return false;

  const keys = Object.keys(fieldErrors).map((k) => k.toLowerCase());
  const allMessages = Object.values(fieldErrors).flat().join(" ");
  if (
    keys.some((k) => k.includes("callback") || k.includes("webhook") || k.includes("url")) ||
    /callback|webhook/i.test(allMessages)
  ) {
    return true;
  }

  // Do not retry if MarzPay explicitly identified a non-callback field (e.g. phone_number, amount, reference).
  if (keys.some((k) => NON_CALLBACK_FIELDS.has(k))) {
    return false;
  }

  const errorCode = typeof json["error_code"] === "string" ? json["error_code"] : "";
  if (
    /validation/i.test(errorCode) ||
    /check your input|validation|invalid|callback/i.test(message)
  ) {
    return true;
  }
  return false;
}

async function postMarzCollect(payload: Record<string, unknown>) {
  const res = await fetch(`${marzpayBaseUrl()}/collect-money`, {
    method: "POST",
    headers: {
      Authorization: authHeader(),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });
  const json = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  return { res, json };
}

export async function marzCollect(input: {
  amount: number;
  phone: string;
  reference: string;
  description: string;
  callbackUrl?: string;
}) {
  const amount = Math.round(Number(input.amount));
  if (!Number.isFinite(amount) || amount < 500) {
    throw new MarzPayError("Payment amount must be at least UGX 500.", { status: 400 });
  }

  const basePayload: Record<string, unknown> = {
    amount,
    phone_number: input.phone.trim(),
    reference: input.reference.trim(),
    description: input.description.trim().slice(0, 255),
    country: "UG",
  };

  const configuredCallback = sanitizeMarzCallbackUrl(getServerEnv("MARZPAY_CALLBACK_URL"));
  const safeCallback = sanitizeMarzCallbackUrl(input.callbackUrl) ?? configuredCallback;
  const initialPayload = safeCallback
    ? { ...basePayload, callback_url: safeCallback }
    : basePayload;

  let { res, json } = await postMarzCollect(initialPayload);
  let retriedWithoutCallback = false;

  if (!res.ok || json["status"] === "error" || json["success"] === false) {
    const fieldErrors = extractFieldErrors(json);
    const rawMsg = typeof json["message"] === "string" ? json["message"] : "";

    // On Vercel/preview domains or strict callback URL checks, retry once without optional callback_url.
    // Checkout & Android clients still settle authoritatively via direct MarzPay status polling.
    if (safeCallback && shouldRetryWithoutCallback(res.status, json, rawMsg, fieldErrors)) {
      retriedWithoutCallback = true;
      console.warn(
        `[MarzPay] Retrying collect-money without callback_url after ${res.status} validation response`,
      );
      ({ res, json } = await postMarzCollect(basePayload));
    }
  }

  if (!res.ok || json["status"] === "error" || json["success"] === false) {
    const fieldErrors = extractFieldErrors(json);
    const message = formatMarzPayMessage(json, res.status, fieldErrors);
    const callbackHost = safeCallback ? new URL(safeCallback).hostname : null;
    console.error("[MarzPay] collect-money rejected", {
      status: res.status,
      errorCode: typeof json["error_code"] === "string" ? json["error_code"] : null,
      fields: Object.keys(fieldErrors),
      amount,
      callbackHost,
      retriedWithoutCallback,
    });
    throw new MarzPayError(message, { status: res.status, raw: json as Json, fieldErrors });
  }

  const dataObj = (json["data"] as Record<string, unknown> | undefined) ?? {};
  const tx = (dataObj["transaction"] as Record<string, unknown> | undefined) ?? dataObj;
  const coll = (dataObj["collection"] as Record<string, unknown> | undefined) ?? {};
  return {
    uuid: (tx["uuid"] ?? dataObj["uuid"] ?? json["uuid"]) as string | undefined,
    status: (tx["status"] ?? dataObj["status"]) as string | undefined,
    providerReference: (coll["provider_transaction_id"] ??
      tx["provider_transaction_id"] ??
      tx["provider_reference"] ??
      dataObj["provider_reference"]) as string | undefined,
    raw: json as Json,
  };
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function parseMarzNumericAmount(candidate: unknown): number {
  if (typeof candidate === "number") return Number.isFinite(candidate) ? candidate : NaN;
  if (typeof candidate === "string") {
    const cleaned = candidate
      .replace(/,/g, "")
      .replace(/^[A-Z]{3}\s+/i, "")
      .replace(/\s+[A-Z]{3}$/i, "")
      .trim();
    if (!cleaned) return NaN;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  const obj = asRecord(candidate);
  if (!obj) return NaN;
  for (const key of ["raw", "formatted", "value"] as const) {
    if (obj[key] !== undefined && obj[key] !== null) {
      const num = parseMarzNumericAmount(obj[key]);
      if (Number.isFinite(num)) return num;
    }
  }
  return NaN;
}

function parseMarzCurrency(candidate: unknown): string | null {
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim().toUpperCase();
  }
  const obj = asRecord(candidate);
  if (obj && typeof obj["currency"] === "string" && obj["currency"].trim()) {
    return obj["currency"].trim().toUpperCase();
  }
  return null;
}

function statusFromEventType(eventType: unknown): string | undefined {
  if (typeof eventType !== "string") return undefined;
  const normalized = eventType.trim().toLowerCase();
  if (normalized === "collection.completed" || normalized === "success") return "completed";
  if (normalized === "collection.failed" || normalized === "failure") return "failed";
  if (normalized === "collection.cancelled" || normalized === "collection.canceled") return "cancelled";
  return undefined;
}

export type ParsedMarzCollectionStatus = {
  status: string | undefined;
  reference: string | undefined;
  uuid: string | undefined;
  amount: number;
  netAmount: number;
  charge: number;
  currency: string | null;
  providerReference: string | undefined;
  raw: Json;
};

/**
 * Parses ALL official MarzPay collection status & callback response shapes:
 * 1. Standard envelope: `{ status: "success", data: { transaction: {...}, collection: {...} } }`
 * 2. Direct callback / `GET /transactions/{uuid}` shape (no `data` wrapper):
 *    `{ event_type: "collection.completed", transaction: {...}, collection: {...} }`
 * 3. Dashboard-registered webhook wrapper:
 *    `{ event_type: "collection.completed", webhook_id: 123, data: { event_type, transaction, collection } }`
 *
 * Always maps `collection.provider_transaction_id` before `transaction.provider_reference`
 * and parses money objects via `.raw` (with formatted-string fallback).
 */
export function parseMarzCollectionPayload(json: Record<string, unknown>): ParsedMarzCollectionStatus {
  const outerData = asRecord(json["data"]);
  const hasEnvelope = Boolean(outerData);
  // Unwrap dashboard `{ data: { transaction, collection } }` or standard `{ status, data: { transaction, collection } }`
  const root = outerData ?? json;

  const tx = asRecord(root["transaction"]) ?? root;
  const coll = asRecord(root["collection"]) ?? asRecord(json["collection"]);

  const eventType = root["event_type"] ?? json["event_type"] ?? root["event"] ?? json["event"];
  const rawTxStatus =
    typeof tx["status"] === "string" && tx["status"].trim() && (tx !== json || !hasEnvelope)
      ? tx["status"].trim()
      : typeof coll?.["status"] === "string" && coll["status"].trim()
        ? coll["status"].trim()
        : typeof root["status"] === "string" && root["status"].trim() && (root !== json || !hasEnvelope)
          ? root["status"].trim()
          : undefined;
  const status = rawTxStatus ?? statusFromEventType(eventType);

  const pickNumeric = (candidates: unknown[], preferPositive = true): number => {
    let fallback = NaN;
    for (const cand of candidates) {
      const parsed = parseMarzNumericAmount(cand);
      if (Number.isFinite(parsed) && (!preferPositive || parsed > 0)) {
        return parsed;
      }
      if (Number.isFinite(parsed) && !Number.isFinite(fallback)) {
        fallback = parsed;
      }
    }
    return fallback;
  };

  const amount = pickNumeric([tx["amount"], coll?.["amount"], root["amount"]], true);
  const netAmount = pickNumeric([tx["net_amount"], coll?.["net_amount"], root["net_amount"]], true);
  const charge = pickNumeric([tx["charge"], coll?.["charge"], root["charge"]], false);

  const currency =
    parseMarzCurrency(tx["amount"]) ??
    parseMarzCurrency(coll?.["amount"]) ??
    parseMarzCurrency(tx["net_amount"]) ??
    parseMarzCurrency(coll?.["net_amount"]) ??
    parseMarzCurrency(tx["currency"]) ??
    parseMarzCurrency(coll?.["currency"]) ??
    parseMarzCurrency(root["currency"]) ??
    null;

  const providerRefCandidates = [
    coll?.["provider_transaction_id"],
    tx["provider_transaction_id"],
    tx["provider_reference"],
    coll?.["provider_reference"],
    root["provider_transaction_id"],
    root["provider_reference"],
  ];
  const providerReference = providerRefCandidates.find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );

  const reference =
    (typeof tx["reference"] === "string" && tx["reference"].trim()) ||
    (typeof root["reference"] === "string" && root["reference"].trim()) ||
    undefined;

  const uuid =
    (typeof tx["uuid"] === "string" && tx["uuid"].trim()) ||
    (typeof root["uuid"] === "string" && root["uuid"].trim()) ||
    undefined;

  return {
    status,
    reference,
    uuid,
    amount,
    netAmount,
    charge,
    currency,
    providerReference,
    raw: json as Json,
  };
}

async function fetchMarzEndpoint(path: string): Promise<{ res: Response; json: Record<string, unknown> }> {
  const res = await fetch(`${marzpayBaseUrl()}${path}`, {
    headers: { Authorization: authHeader(), Accept: "application/json" },
  });
  const json = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  return { res, json };
}

function isFinalMarzStatus(status: string | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return [
    "successful",
    "success",
    "completed",
    "complete",
    "paid",
    "failed",
    "failure",
    "cancelled",
    "canceled",
    "declined",
    "rejected",
    "expired",
    "reversed",
  ].includes(s);
}

/**
 * Fetches the authoritative status of a collection from MarzPay.
 * Queries `GET /collect-money/{uuid}` first, and automatically falls back to
 * `GET /transactions/{uuid}` (callback-shaped authoritative record per MarzPay spec)
 * whenever `/collect-money/{uuid}` errors, omits amount/status, or still reports pending/processing.
 */
export async function marzGetCollection(uuid: string): Promise<ParsedMarzCollectionStatus> {
  const encodedUuid = encodeURIComponent(uuid);
  const primary = await fetchMarzEndpoint(`/collect-money/${encodedUuid}`);

  let parsedPrimary: ParsedMarzCollectionStatus | null = null;
  if (primary.res.ok && primary.json["status"] !== "error") {
    parsedPrimary = parseMarzCollectionPayload(primary.json);
    if (isFinalMarzStatus(parsedPrimary.status) && Number.isFinite(parsedPrimary.amount) && parsedPrimary.amount > 0) {
      return parsedPrimary;
    }
  }

  // Fallback to GET /transactions/{uuid} (per MarzPay spec section 9) when primary failed,
  // is still processing/pending, or omitted amount/provider_transaction_id.
  try {
    const fallback = await fetchMarzEndpoint(`/transactions/${encodedUuid}`);
    if (fallback.res.ok && fallback.json["status"] !== "error") {
      const parsedFallback = parseMarzCollectionPayload(fallback.json);
      if (parsedPrimary) {
        // Prefer whichever has a final status, and merge any missing fields (amount, currency, provider_transaction_id)
        const primaryFinal = isFinalMarzStatus(parsedPrimary.status);
        const fallbackFinal = isFinalMarzStatus(parsedFallback.status);
        const chosen = fallbackFinal && !primaryFinal ? parsedFallback : parsedPrimary;
        const other = chosen === parsedFallback ? parsedPrimary : parsedFallback;
        const mergePositive = (a: number, b: number) =>
          Number.isFinite(a) && a > 0
            ? a
            : Number.isFinite(b) && b > 0
              ? b
              : Number.isFinite(a)
                ? a
                : b;
        return {
          status: chosen.status ?? other.status,
          reference: chosen.reference ?? other.reference,
          uuid: chosen.uuid ?? other.uuid,
          amount: mergePositive(chosen.amount, other.amount),
          netAmount: mergePositive(chosen.netAmount, other.netAmount),
          charge: Number.isFinite(chosen.charge) ? chosen.charge : other.charge,
          currency: chosen.currency ?? other.currency,
          providerReference: chosen.providerReference ?? other.providerReference,
          raw: chosen.raw,
        };
      }
      return parsedFallback;
    }
  } catch {
    // Keep primary result/error below if /transactions/{uuid} is temporarily unreachable
  }

  if (parsedPrimary) {
    return parsedPrimary;
  }

  const fieldErrors = extractFieldErrors(primary.json);
  throw new MarzPayError(formatMarzPayMessage(primary.json, primary.res.status, fieldErrors), {
    status: primary.res.status,
    raw: primary.json as Json,
    fieldErrors,
  });
}

/**
 * Looks up a collection transaction by our UUID `reference` via MarzPay's `GET /transactions`
 * endpoint. Used when a payment row in our database is missing `provider_uuid`.
 */
export async function marzFindTransactionByReference(
  reference: string,
): Promise<ParsedMarzCollectionStatus | null> {
  const target = reference.trim().toLowerCase();
  if (!target) return null;

  const extractList = (json: Record<string, unknown>): Record<string, unknown>[] => {
    const dataObj = asRecord(json["data"]);
    const candidates = [
      dataObj?.["transactions"],
      dataObj?.["data"],
      json["transactions"],
      json["data"],
    ];
    for (const c of candidates) {
      if (Array.isArray(c)) {
        return c.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
      }
    }
    return [];
  };

  for (const path of [
    `/transactions?reference=${encodeURIComponent(reference.trim())}`,
    `/transactions?per_page=100`,
  ]) {
    try {
      const { res, json } = await fetchMarzEndpoint(path);
      if (!res.ok || json["status"] === "error") continue;

      // Single-object match
      const direct = parseMarzCollectionPayload(json);
      if (direct.reference?.toLowerCase() === target) {
        return direct;
      }

      // Paginated list match
      const list = extractList(json);
      for (const item of list) {
        const parsed = parseMarzCollectionPayload(item);
        if (parsed.reference?.toLowerCase() === target) {
          if (parsed.uuid && (!isFinalMarzStatus(parsed.status) || !Number.isFinite(parsed.amount))) {
            try {
              return await marzGetCollection(parsed.uuid);
            } catch {
              return parsed;
            }
          }
          return parsed;
        }
      }
    } catch {
      // Try next lookup path
    }
  }

  return null;
}
