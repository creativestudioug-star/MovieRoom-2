import { afterEach, describe, expect, it, vi } from "vitest";
import { MarzPayError, marzCollect, sanitizeMarzCallbackUrl } from "./marzpay.server";

describe("MarzPay server integration", () => {
  const prevKey = process.env["MARZPAY_API_KEY"];
  const prevSecret = process.env["MARZPAY_API_SECRET"];

  afterEach(() => {
    vi.unstubAllGlobals();
    if (prevKey === undefined) delete process.env["MARZPAY_API_KEY"];
    else process.env["MARZPAY_API_KEY"] = prevKey;
    if (prevSecret === undefined) delete process.env["MARZPAY_API_SECRET"];
    else process.env["MARZPAY_API_SECRET"] = prevSecret;
  });

  it("sanitizes callback_url to allow public HTTPS URLs and omit local/http/oversized URLs", () => {
    expect(sanitizeMarzCallbackUrl("https://moviestream.vercel.app/api/public/marzpay/webhook")).toBe(
      "https://moviestream.vercel.app/api/public/marzpay/webhook",
    );
    expect(sanitizeMarzCallbackUrl("http://localhost:3000/api/public/marzpay/webhook")).toBeUndefined();
    expect(sanitizeMarzCallbackUrl("https://localhost/api/public/marzpay/webhook")).toBeUndefined();
    expect(sanitizeMarzCallbackUrl("https://192.168.1.10/api/public/marzpay/webhook")).toBeUndefined();
    expect(sanitizeMarzCallbackUrl("http://moviestream.vercel.app/api/public/marzpay/webhook")).toBeUndefined();
    expect(sanitizeMarzCallbackUrl(`https://moviestream.vercel.app/${"a".repeat(250)}`)).toBeUndefined();
  });

  it("retries without callback_url when MarzPay rejects a Vercel callback link with validation error", async () => {
    process.env["MARZPAY_API_KEY"] = "test-key";
    process.env["MARZPAY_API_SECRET"] = "test-secret";

    const sentPayloads: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sentPayloads.push(body);
      if ("callback_url" in body) {
        return new Response(
          JSON.stringify({
            status: "error",
            message: "Please check your input and try again.",
            errors: { callback_url: ["The callback url is not allowed."] },
          }),
          { status: 422, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          status: "success",
          data: {
            transaction: {
              uuid: "11111111-2222-4333-8444-555555555555",
              status: "processing",
              provider_reference: "MZ-REF-1",
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await marzCollect({
      amount: 3000,
      phone: "+256772123456",
      reference: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      description: "MovieStream Weekly plan",
      callbackUrl: "https://moviestream-abc.vercel.app/api/public/marzpay/webhook",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentPayloads[0]).toHaveProperty(
      "callback_url",
      "https://moviestream-abc.vercel.app/api/public/marzpay/webhook",
    );
    expect(sentPayloads[1]).not.toHaveProperty("callback_url");
    expect(res.uuid).toBe("11111111-2222-4333-8444-555555555555");
    expect(res.providerReference).toBe("MZ-REF-1");
  });

  it("omits localhost callback_url automatically without failing", async () => {
    process.env["MARZPAY_API_KEY"] = "test-key";
    process.env["MARZPAY_API_SECRET"] = "test-secret";

    const sentPayloads: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            status: "success",
            data: { transaction: { uuid: "22222222-2222-4333-8444-555555555555", status: "pending" } },
          }),
          { status: 200 },
        );
      }),
    );

    const res = await marzCollect({
      amount: 12000,
      phone: "+256701123456",
      reference: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      description: "MovieStream Monthly plan",
      callbackUrl: "http://localhost:3000/api/public/marzpay/webhook",
    });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]).not.toHaveProperty("callback_url");
    expect(res.uuid).toBe("22222222-2222-4333-8444-555555555555");
  });

  it("surfaces field-level MarzPay validation errors cleanly without retrying phone errors", async () => {
    process.env["MARZPAY_API_KEY"] = "test-key";
    process.env["MARZPAY_API_SECRET"] = "test-secret";

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          status: "error",
          message: "Please check your input and try again.",
          errors: { phone_number: ["The phone number is not registered for mobile money."] },
        }),
        { status: 422 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      marzCollect({
        amount: 3000,
        phone: "+256772123456",
        reference: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        description: "MovieStream Weekly plan",
        callbackUrl: "https://moviestream.vercel.app/api/public/marzpay/webhook",
      }),
    ).rejects.toThrow(/phone number: The phone number is not registered for mobile money/);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    try {
      await marzCollect({
        amount: 3000,
        phone: "+256772123456",
        reference: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        description: "MovieStream Weekly plan",
      });
    } catch (e) {
      expect(e).toBeInstanceOf(MarzPayError);
      expect((e as MarzPayError).status).toBe(422);
    }
  });

  it("retries without callback_url on generic VALIDATION_ERROR without field details", async () => {
    process.env["MARZPAY_API_KEY"] = '"quoted-key"';
    process.env["MARZPAY_API_SECRET"] = '"quoted-secret"';

    const sentHeaders: string[] = [];
    const sentPayloads: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      sentHeaders.push(headers["Authorization"] ?? "");
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sentPayloads.push(body);
      if ("callback_url" in body) {
        return new Response(
          JSON.stringify({
            status: "error",
            message: "Please check your input and try again.",
            error_code: "VALIDATION_ERROR",
          }),
          { status: 422, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          status: "success",
          data: { transaction: { uuid: "33333333-3333-4333-8333-333333333333", status: "pending" } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await marzCollect({
      amount: 3000,
      phone: "+256772123456",
      reference: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      description: "MovieStream Weekly plan",
      callbackUrl: "https://moviestream-preview.vercel.app/api/public/marzpay/webhook",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentHeaders[0]).toBe(`Basic ${Buffer.from("quoted-key:quoted-secret").toString("base64")}`);
    expect(sentPayloads[1]).not.toHaveProperty("callback_url");
    expect(res.uuid).toBe("33333333-3333-4333-8333-333333333333");
  });

  it("verifies official MarzPay X-MarzPay-Signature t={ts},v1={hmac} format and defers cleanly when MARZPAY_WEBHOOK_SECRET is unset", async () => {
    const crypto = await import("node:crypto");
    const { verifyMarzPayWebhookSignature } = await import("./marzpay.server");
    const secret = "whsec_live_test_secret_12345";
    const ts = String(Math.floor(Date.now() / 1000));
    const rawBody = JSON.stringify({
      event_type: "collection.completed",
      transaction: {
        uuid: "4e7fb3fa-c13a-4b05-8acd-cf60ff68cb94",
        reference: "c97fae8b-9b7f-4192-9f72-6f0859d33e67",
        status: "completed",
      },
    });
    const sig = crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`, "utf8").digest("hex");

    // Official MarzPay headers
    const headers = new Headers({
      "X-MarzPay-Timestamp": ts,
      "X-MarzPay-Signature": `t=${ts},v1=${sig}`,
    });
    const okRes = verifyMarzPayWebhookSignature(rawBody, headers, { MARZPAY_WEBHOOK_SECRET: secret });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.verified).toBe(true);

    // Works even if only X-MarzPay-Signature carries t=...,v1=...
    const sigOnlyHeaders = new Headers({ "X-MarzPay-Signature": `t=${ts},v1=${sig}` });
    const okSigOnly = verifyMarzPayWebhookSignature(rawBody, sigOnlyHeaders, { MARZPAY_WEBHOOK_SECRET: secret });
    expect(okSigOnly.ok).toBe(true);

    // Rejects tampered v1 when MARZPAY_WEBHOOK_SECRET is configured
    const badHeaders = new Headers({
      "X-MarzPay-Timestamp": ts,
      "X-MarzPay-Signature": `t=${ts},v1=${"0".repeat(64)}`,
    });
    expect(verifyMarzPayWebhookSignature(rawBody, badHeaders, { MARZPAY_WEBHOOK_SECRET: secret }).ok).toBe(false);

    // Valid legacy raw-body HMAC without timestamp is accepted as unverified (forces MarzPay API re-check)
    const legacySig = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
    const legacyRes = verifyMarzPayWebhookSignature(
      rawBody,
      new Headers({ "X-MarzPay-Signature": legacySig }),
      { MARZPAY_WEBHOOK_SECRET: secret },
    );
    expect(legacyRes.ok).toBe(true);
    if (legacyRes.ok) expect(legacyRes.verified).toBe(false);

    // When MARZPAY_WEBHOOK_SECRET is unset (only MARZPAY_API_SECRET set), allow API status check without trusting body
    const unconfiguredRes = verifyMarzPayWebhookSignature(rawBody, headers, {
      MARZPAY_API_SECRET: "different-api-secret",
    });
    expect(unconfiguredRes.ok).toBe(true);
    if (unconfiguredRes.ok) expect(unconfiguredRes.verified).toBe(false);
  });

  it("parses direct callback, dashboard-wrapped webhook, and guards against empty success envelopes", async () => {
    const { parseMarzCollectionPayload } = await import("./marzpay.server");

    const directCallback = {
      event_type: "collection.completed",
      transaction: {
        uuid: "4e7fb3fa-c13a-4b05-8acd-cf60ff68cb94",
        reference: "c97fae8b-9b7f-4192-9f72-6f0859d33e67",
        status: "completed",
        amount: { formatted: "10,000.00", raw: 10000, currency: "UGX" },
      },
      collection: {
        provider: "mtn",
        phone_number: "+256712345678",
        amount: { formatted: "10,000.00", raw: 10000, currency: "UGX" },
        provider_transaction_id: "148769164724",
      },
    };
    const p1 = parseMarzCollectionPayload(directCallback);
    expect(p1.status).toBe("completed");
    expect(p1.reference).toBe("c97fae8b-9b7f-4192-9f72-6f0859d33e67");
    expect(p1.uuid).toBe("4e7fb3fa-c13a-4b05-8acd-cf60ff68cb94");
    expect(p1.amount).toBe(10000);
    expect(p1.currency).toBe("UGX");
    expect(p1.providerReference).toBe("148769164724");

    // Dashboard-registered webhook wraps payload under `data`
    const dashboardWebhook = {
      event_type: "collection.completed",
      webhook_id: 123,
      business_id: 456,
      data: directCallback,
    };
    const p2 = parseMarzCollectionPayload(dashboardWebhook);
    expect(p2.status).toBe("completed");
    expect(p2.reference).toBe("c97fae8b-9b7f-4192-9f72-6f0859d33e67");
    expect(p2.amount).toBe(10000);
    expect(p2.providerReference).toBe("148769164724");

    // Empty outer envelope { status: "success", data: {} } MUST NOT be mistaken for a paid transaction
    const emptyEnvelope = parseMarzCollectionPayload({ status: "success", data: {} });
    expect(emptyEnvelope.status).toBeUndefined();
    expect(Number.isNaN(emptyEnvelope.amount)).toBe(true);
  });

  it("falls back to GET /transactions/{uuid} when GET /collect-money/{uuid} is still processing or omits amount", async () => {
    const { marzGetCollection } = await import("./marzpay.server");
    process.env["MARZPAY_API_KEY"] = "test-key";
    process.env["MARZPAY_API_SECRET"] = "test-secret";

    const calledUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: RequestInfo | URL) => {
        const u = String(url);
        calledUrls.push(u);
        if (u.includes("/collect-money/")) {
          return new Response(
            JSON.stringify({
              status: "success",
              data: {
                transaction: {
                  uuid: "4e7fb3fa-c13a-4b05-8acd-cf60ff68cb94",
                  reference: "c97fae8b-9b7f-4192-9f72-6f0859d33e67",
                  status: "processing",
                  provider_reference: null,
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // GET /transactions/{uuid} returns callback-shaped body per MarzPay spec
        return new Response(
          JSON.stringify({
            event_type: "collection.completed",
            transaction: {
              uuid: "4e7fb3fa-c13a-4b05-8acd-cf60ff68cb94",
              reference: "c97fae8b-9b7f-4192-9f72-6f0859d33e67",
              status: "completed",
              amount: { formatted: "5,000.00", raw: 5000, currency: "UGX" },
            },
            collection: {
              amount: { formatted: "5,000.00", raw: 5000, currency: "UGX" },
              provider_transaction_id: "MTN-99887766",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const result = await marzGetCollection("4e7fb3fa-c13a-4b05-8acd-cf60ff68cb94");
    expect(calledUrls.some((u) => u.includes("/collect-money/4e7fb3fa-c13a-4b05-8acd-cf60ff68cb94"))).toBe(true);
    expect(calledUrls.some((u) => u.includes("/transactions/4e7fb3fa-c13a-4b05-8acd-cf60ff68cb94"))).toBe(true);
    expect(result.status).toBe("completed");
    expect(result.amount).toBe(5000);
    expect(result.currency).toBe("UGX");
    expect(result.providerReference).toBe("MTN-99887766");
  });

  it("accepts customer-paid MarzPay fee surcharges (e.g. UGX 4,000 -> UGX 4,120) while strictly rejecting underpayments", async () => {
    const { parseMarzCollectionPayload } = await import("./marzpay.server");
    const { isAcceptableSettledAmount } = await import("./payment-settle.server");

    const withFees = parseMarzCollectionPayload({
      event_type: "collection.completed",
      transaction: {
        uuid: "4e7fb3fa-c13a-4b05-8acd-cf60ff68cb94",
        reference: "c97fae8b-9b7f-4192-9f72-6f0859d33e67",
        status: "completed",
        amount: { formatted: "4,120.00", raw: 4120, currency: "UGX" },
        charge: { formatted: "120.00", raw: 120, currency: "UGX" },
        net_amount: { formatted: "4,000.00", raw: 4000, currency: "UGX" },
      },
    });
    expect(withFees.amount).toBe(4120);
    expect(withFees.charge).toBe(120);
    expect(withFees.netAmount).toBe(4000);

    // Exact match (merchant pays fee)
    expect(isAcceptableSettledAmount({ expectedAmount: 4000, receivedAmount: 4000 })).toBe(true);
    // Customer pays 3% fee with explicit net_amount / charge breakdown
    expect(
      isAcceptableSettledAmount({
        expectedAmount: 4000,
        receivedAmount: 4120,
        netAmount: 4000,
        charge: 120,
      }),
    ).toBe(true);
    // Customer pays 3% fee when status endpoint omits charge / net_amount
    expect(isAcceptableSettledAmount({ expectedAmount: 4000, receivedAmount: 4120 })).toBe(true);
    // Strict underpayment rejection
    expect(isAcceptableSettledAmount({ expectedAmount: 4000, receivedAmount: 3999 })).toBe(false);
    expect(isAcceptableSettledAmount({ expectedAmount: 10000, receivedAmount: 500 })).toBe(false);
    // Reject gross unit/100x discrepancies when no matching net_amount exists
    expect(isAcceptableSettledAmount({ expectedAmount: 4000, receivedAmount: 400000 })).toBe(false);
  });
});
