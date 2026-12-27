import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REAWAP_API_BASE_URL,
  DEFAULT_WHATSAPP_WELCOME_MESSAGE,
  normalizeWhatsAppRecipient,
  renderWhatsAppWelcomeMessage,
  sendReawapWhatsAppMessage,
  validateReawapBaseUrl,
} from "@/lib/whatsapp-welcome.server";
import { redactSecretsFromText } from "@/lib/env.server";

describe("Reawap WhatsApp Welcome Message Helpers", () => {
  it("validates public HTTPS Reawap base URLs and blocks SSRF targets", () => {
    expect(validateReawapBaseUrl("https://reawap.com/api/v1")).toBe("https://reawap.com/api/v1");
    expect(validateReawapBaseUrl("https://reawap.com/api/v1/")).toBe("https://reawap.com/api/v1");
    expect(validateReawapBaseUrl("http://reawap.com/api/v1")).toBeNull();
    expect(validateReawapBaseUrl("https://localhost/api/v1")).toBeNull();
    expect(validateReawapBaseUrl("https://127.0.0.1/api/v1")).toBeNull();
    expect(validateReawapBaseUrl("https://169.254.169.254/latest")).toBeNull();
    expect(validateReawapBaseUrl("https://10.0.0.1/api")).toBeNull();
    expect(validateReawapBaseUrl("https://user:pass@reawap.com/api/v1")).toBeNull();
    expect(validateReawapBaseUrl("https://reawap.com/api/v1?foo=bar")).toBeNull();
  });

  it("normalizes Ugandan and international phone numbers to E.164", () => {
    expect(normalizeWhatsAppRecipient("0772 123 456")).toBe("+256772123456");
    expect(normalizeWhatsAppRecipient("256701234567")).toBe("+256701234567");
    expect(normalizeWhatsAppRecipient("+254712345678")).toBe("+254712345678");
    expect(normalizeWhatsAppRecipient("abc")).toBeNull();
    expect(normalizeWhatsAppRecipient("")).toBeNull();
  });

  it("renders default and admin-customized welcome messages with optional placeholders", () => {
    expect(renderWhatsAppWelcomeMessage(null)).toBe(DEFAULT_WHATSAPP_WELCOME_MESSAGE);
    expect(renderWhatsAppWelcomeMessage("")).toBe(
      "Welcome to MovieStream! Do you need any help?",
    );
    expect(
      renderWhatsAppWelcomeMessage("Hi {first_name}, welcome to MovieStream!", {
        fullName: "Sarah Namukasa",
      }),
    ).toBe("Hi Sarah, welcome to MovieStream!");
    expect(
      renderWhatsAppWelcomeMessage("Hello {name}, need help?", {
        fullName: "",
      }),
    ).toBe("Hello there, need help?");
  });
});

describe("Reawap API v1 Delivery & Error Mapping", () => {
  const originalKey = process.env["REAWAP_API_KEY"];

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env["REAWAP_API_KEY"];
    } else {
      process.env["REAWAP_API_KEY"] = originalKey;
    }
  });

  it("sends POST /messages with Bearer token and { to, text } JSON payload", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: "msg_8f2k", status: "queued" }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const res = await sendReawapWhatsAppMessage({
      to: "0772 123 456",
      text: DEFAULT_WHATSAPP_WELCOME_MESSAGE,
      apiKey: "rw_live_test_token_12345",
      baseUrl: DEFAULT_REAWAP_API_BASE_URL,
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]!;
    expect(calledUrl).toBe("https://reawap.com/api/v1/messages");
    expect(calledInit?.method).toBe("POST");
    expect(calledInit?.headers).toMatchObject({
      Authorization: "Bearer rw_live_test_token_12345",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(calledInit?.body))).toEqual({
      to: "+256772123456",
      text: "Welcome to MovieStream! Do you need any help?",
    });

    expect(res).toMatchObject({
      ok: true,
      messageId: "msg_8f2k",
      status: "queued",
      httpStatus: 202,
      to: "+256772123456",
    });
  });

  it("maps Reawap error statuses cleanly and redacts REAWAP_API_KEY from server logs", async () => {
    const offlineFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ code: "number_offline", message: "WhatsApp disconnected" }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const offlineRes = await sendReawapWhatsAppMessage({
      to: "+256772123456",
      text: "Hello",
      apiKey: "rw_live_secret_xyz",
      fetchImpl: offlineFetch,
    });
    expect(offlineRes.ok).toBe(false);
    if (!offlineRes.ok) {
      expect(offlineRes.code).toBe("NUMBER_OFFLINE");
      expect(offlineRes.httpStatus).toBe(409);
    }

    const notConfigured = await sendReawapWhatsAppMessage({
      to: "+256772123456",
      text: "Hello",
      apiKey: null,
    });
    expect(notConfigured.ok).toBe(false);
    if (!notConfigured.ok) {
      expect(notConfigured.code).toBe("NOT_CONFIGURED");
    }

    process.env["REAWAP_API_KEY"] = "rw_live_super_secret_999888";
    const redacted = redactSecretsFromText(
      "Reawap auth failed for Bearer rw_live_super_secret_999888",
    );
    expect(redacted).not.toContain("rw_live_super_secret_999888");
    expect(redacted).toContain("[REDACTED]");
  });

  it("extracts redacted messages from plain PostgREST error objects in sanitizeServerError", async () => {
    const { sanitizeServerError } = await import("@/lib/env.server");
    process.env["REAWAP_API_KEY"] = "rw_live_secret_pg_42";
    const msg = sanitizeServerError({
      code: "PGRST205",
      message: "Could not find table public.whatsapp_welcome_settings for rw_live_secret_pg_42",
    });
    expect(msg).toContain("Could not find table public.whatsapp_welcome_settings");
    expect(msg).not.toContain("rw_live_secret_pg_42");
    expect(msg).not.toBe("An internal server error occurred.");
  });

  it("saves and reloads a customized welcome message via whatsapp_welcome_settings", async () => {
    const { updateWhatsAppWelcomeSettings, getWhatsAppWelcomeSettings } = await import(
      "@/lib/whatsapp-welcome.server"
    );
    let savedRow: Record<string, unknown> | null = null;
    const mockAdmin = {
      from(table: string) {
        if (table !== "whatsapp_welcome_settings") {
          throw new Error(`Unexpected table: ${table}`);
        }
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          async maybeSingle() {
            return { data: savedRow, error: null };
          },
          async upsert(payload: Record<string, unknown>) {
            savedRow = { ...payload };
            return { error: null };
          },
        };
      },
    };

    const updated = await updateWhatsAppWelcomeSettings({
      enabled: true,
      welcomeMessage: "Hey {first_name}, welcome to MovieStream! Reply anytime for help.",
      apiBaseUrl: "https://reawap.com/api/v1",
      updatedBy: "00000000-0000-4000-8000-000000000001",
      admin: mockAdmin as unknown as Parameters<typeof updateWhatsAppWelcomeSettings>[0]["admin"],
    });
    expect(updated.storageBackend).toBe("whatsapp_welcome_settings");
    expect(updated.welcomeMessage).toBe(
      "Hey {first_name}, welcome to MovieStream! Reply anytime for help.",
    );

    const reloaded = await getWhatsAppWelcomeSettings({
      bypassCache: true,
      admin: mockAdmin as unknown as Parameters<typeof getWhatsAppWelcomeSettings>[0]["admin"],
    });
    expect(reloaded.welcomeMessage).toBe(
      "Hey {first_name}, welcome to MovieStream! Reply anytime for help.",
    );
    expect(reloaded.enabled).toBe(true);
  });
});
