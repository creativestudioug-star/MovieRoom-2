import crypto from "node:crypto";
import { createFileRoute } from "@tanstack/react-router";
import { sanitizeServerError } from "@/lib/env.server";
import { apiErrorResponse } from "@/lib/http-security.server";
import {
  parseMarzCollectionPayload,
  verifyMarzPayWebhookSignature,
} from "@/lib/marzpay.server";
import { logSecurityEvent } from "@/lib/security-log.server";
import { MAX_WEBHOOK_JSON_BYTES } from "@/lib/validation.server";

// MarzPay callback & dashboard webhook handler.
// Supports both official MarzPay shapes:
//   - Direct per-request `callback_url`: `{ event_type, transaction, collection, metadata? }`
//   - Dashboard-registered webhook:      `{ event_type, webhook_id, business_id, data: { event_type, transaction, collection } }`
//
// Security & reliability guarantees:
// 1. Verifies cryptographic HMAC-SHA256 signature (`X-MarzPay-Signature: t=...,v1=...`) when MARZPAY_WEBHOOK_SECRET is configured.
// 2. Deduplicates finalized deliveries via in-memory + DB `payment_webhook_events`, recording keys ONLY after final settlement so retries after transient errors are never dropped.
// 3. Re-verifies transaction reference, exact amount, currency, and status via MarzPay's API (`GET /collect-money/{uuid}` + `GET /transactions/{uuid}`) before activating any subscription.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Bounded in-memory replay cache (10 min TTL) complementing the durable DB unique constraint
const REPLAY_TTL_MS = 10 * 60_000;
const MAX_REPLAY_KEYS = 5_000;
const seenWebhookEvents = new Map<string, number>();

function isMemoryReplay(eventKey: string): boolean {
  const now = Date.now();
  const prev = seenWebhookEvents.get(eventKey);
  if (prev && prev > now) return true;
  if (prev && prev <= now) seenWebhookEvents.delete(eventKey);
  return false;
}

function recordMemoryReplay(eventKey: string): void {
  const now = Date.now();
  if (seenWebhookEvents.size >= MAX_REPLAY_KEYS) {
    for (const [k, exp] of seenWebhookEvents.entries()) {
      if (exp <= now) seenWebhookEvents.delete(k);
    }
    if (seenWebhookEvents.size >= MAX_REPLAY_KEYS) {
      const oldest = seenWebhookEvents.keys().next().value;
      if (oldest !== undefined) seenWebhookEvents.delete(oldest);
    }
  }
  seenWebhookEvents.set(eventKey, now + REPLAY_TTL_MS);
}

export function _resetWebhookReplayCacheForTests(): void {
  seenWebhookEvents.clear();
}

export const Route = createFileRoute("/api/public/marzpay/webhook")({
  server: {
    handlers: {
      GET: async () => new Response("ok", { status: 200 }),
      HEAD: async () => new Response(null, { status: 200 }),
      POST: async ({ request }) => {
        const contentLength = Number.parseInt(request.headers.get("content-length") ?? "", 10);
        if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_JSON_BYTES) {
          return apiErrorResponse("Webhook payload too large.", 413, "PAYLOAD_TOO_LARGE", request);
        }

        const rawBody = await request.text();
        if (Buffer.byteLength(rawBody, "utf8") > MAX_WEBHOOK_JSON_BYTES) {
          return apiErrorResponse("Webhook payload too large.", 413, "PAYLOAD_TOO_LARGE", request);
        }

        // 1. Cryptographic signature verification BEFORE parsing untrusted JSON
        const sigCheck = verifyMarzPayWebhookSignature(rawBody, request.headers);
        if (!sigCheck.ok) {
          logSecurityEvent({
            event: "payment.webhook_invalid_signature",
            severity: "high",
            request,
            statusCode: 401,
            reason: sigCheck.reason,
          });
          return apiErrorResponse("Invalid webhook signature.", 401, "UNAUTHORIZED", request);
        }

        let jsonObj: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(rawBody);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return apiErrorResponse("Malformed webhook payload.", 400, "INVALID_JSON", request);
          }
          jsonObj = parsed as Record<string, unknown>;
        } catch {
          return apiErrorResponse("Malformed webhook payload.", 400, "INVALID_JSON", request);
        }

        const parsedPayload = parseMarzCollectionPayload(jsonObj);
        const validRef =
          parsedPayload.reference && UUID_RE.test(parsedPayload.reference)
            ? parsedPayload.reference
            : null;
        const validUuid =
          parsedPayload.uuid && UUID_RE.test(parsedPayload.uuid)
            ? parsedPayload.uuid
            : null;
        const reportedStatus = (parsedPayload.status ?? "").toLowerCase();

        if (!validRef && !validUuid) {
          return new Response(JSON.stringify({ ok: true, ignored: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        // 2. Build deterministic event key (includes event status so processing -> completed never collides)
        const rawEventId =
          sigCheck.eventKeyHint ||
          (typeof jsonObj["id"] === "string" && jsonObj["id"].trim() ? jsonObj["id"].trim() : null);
        const eventKey =
          rawEventId ||
          crypto
            .createHash("sha256")
            .update(`marzpay:${validRef ?? ""}:${validUuid ?? ""}:${reportedStatus}`)
            .digest("hex");

        if (isMemoryReplay(eventKey)) {
          logSecurityEvent({
            event: "payment.webhook_replay",
            severity: "warn",
            request,
            statusCode: 200,
            reason: "Duplicate finalized webhook event ignored by replay guard",
            details: { reference: validRef, providerUuid: validUuid },
          });
          return new Response(JSON.stringify({ ok: true, duplicate: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        // Durable cross-instance replay check against payment_webhook_events
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const { data: existingEvent } = await (supabaseAdmin as any)
            .from("payment_webhook_events")
            .select("event_key")
            .eq("provider", "marzpay")
            .eq("event_key", eventKey)
            .maybeSingle();
          if (existingEvent) {
            recordMemoryReplay(eventKey);
            logSecurityEvent({
              event: "payment.webhook_replay",
              severity: "warn",
              request,
              statusCode: 200,
              reason: "Duplicate finalized webhook event ignored by DB replay guard",
              details: { reference: validRef, providerUuid: validUuid },
            });
            return new Response(JSON.stringify({ ok: true, duplicate: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
        } catch {
          // Table may not exist on older unmigrated deployments
        }

        let payment: { id: string; status: string; provider_uuid: string | null } | null = null;
        if (validRef) {
          const { data } = await supabaseAdmin
            .from("payments")
            .select("id,status,provider_uuid")
            .eq("reference", validRef)
            .maybeSingle();
          payment = data;
        }
        if (!payment && validUuid) {
          const { data } = await supabaseAdmin
            .from("payments")
            .select("id,status,provider_uuid")
            .eq("provider_uuid", validUuid)
            .maybeSingle();
          payment = data;
        }

        if (!payment) {
          return new Response(JSON.stringify({ ok: true, ignored: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        // Backfill missing provider_uuid only when the webhook signature is fully verified
        if (sigCheck.verified && !payment.provider_uuid && validUuid) {
          await supabaseAdmin
            .from("payments")
            .update({ provider_uuid: validUuid, updated_at: new Date().toISOString() })
            .eq("id", payment.id);
        }

        // Only skip already-failed payments; always allow pending AND confirmed payments through
        // so confirmed payments missing a subscription row are self-healed idempotently.
        if (payment.status === "failed") {
          recordMemoryReplay(eventKey);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        const { settlePaymentDetailed } = await import("@/lib/payment-settle.server");
        try {
          const outcome = await settlePaymentDetailed(payment.id, {
            verifiedWebhook: sigCheck.verified ? parsedPayload : null,
          });

          // Only record replay key once the payment reached a final state (never lock out retries
          // if MarzPay's status endpoint briefly lagged and returned pending/processing).
          if (outcome.status === "successful" || outcome.status === "failed") {
            recordMemoryReplay(eventKey);
            try {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              await (supabaseAdmin as any)
                .from("payment_webhook_events")
                .insert({
                  provider: "marzpay",
                  event_key: eventKey,
                  payment_reference: validRef ?? validUuid ?? "",
                });
            } catch {
              // Ignore duplicate key or unmigrated table
            }
          }
        } catch (e) {
          const safeMsg = sanitizeServerError(e);
          logSecurityEvent({
            event: "payment.verification_failed",
            severity: "high",
            request,
            statusCode: 500,
            reason: safeMsg,
            details: { paymentId: payment.id },
          });
          return apiErrorResponse("Temporary settlement error; please retry.", 500, "INTERNAL_ERROR", request);
        }

        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  },
});
