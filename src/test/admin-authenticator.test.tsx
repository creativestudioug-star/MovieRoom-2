import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mfaMocks = vi.hoisted(() => ({
  listFactors: vi.fn(),
  enroll: vi.fn(),
  challenge: vi.fn(),
  verify: vi.fn(),
  unenroll: vi.fn(),
  getSession: vi.fn(),
  refreshSession: vi.fn(),
  recordAdminMfaChangeFn: vi.fn(),
  requestAdminMfaRecoveryFn: vi.fn(),
  completeAdminMfaRecoveryFn: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      mfa: {
        listFactors: mfaMocks.listFactors,
        enroll: mfaMocks.enroll,
        challenge: mfaMocks.challenge,
        verify: mfaMocks.verify,
        unenroll: mfaMocks.unenroll,
      },
      getSession: mfaMocks.getSession,
      refreshSession: mfaMocks.refreshSession,
    },
  },
}));

vi.mock("@/lib/admin.functions", () => ({
  recordAdminMfaChangeFn: mfaMocks.recordAdminMfaChangeFn,
  requestAdminMfaRecoveryFn: mfaMocks.requestAdminMfaRecoveryFn,
  completeAdminMfaRecoveryFn: mfaMocks.completeAdminMfaRecoveryFn,
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  AdminAuthenticatorManager,
  buildUniqueAuthenticatorName,
  isSafeQrDataUri,
} from "@/components/ms/admin/AdminAuthenticatorManager";
import { AdminMfaGate } from "@/components/ms/admin/AdminMfaGate";

const SAMPLE_SVG_QR = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'></svg>";

describe("Admin multi-authenticator support", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaMocks.getSession.mockResolvedValue({ data: { session: null } });
    mfaMocks.refreshSession.mockResolvedValue({ data: { session: null }, error: null });
    mfaMocks.recordAdminMfaChangeFn.mockResolvedValue({ ok: true });
    mfaMocks.requestAdminMfaRecoveryFn.mockResolvedValue({
      ok: true,
      maskedEmail: "cr***@gmail.com",
    });
    mfaMocks.completeAdminMfaRecoveryFn.mockResolvedValue({ ok: true, removedCount: 1 });
    mfaMocks.unenroll.mockResolvedValue({ data: { id: "removed" }, error: null });
  });

  it("generates unique authenticator names without colliding with existing factors", () => {
    expect(buildUniqueAuthenticatorName([])).toBe("MovieStream Admin Authenticator");
    expect(buildUniqueAuthenticatorName(["MovieStream Admin Authenticator"])).toBe(
      "MovieStream Admin Authenticator (2)",
    );
    expect(
      buildUniqueAuthenticatorName(
        ["Work iPhone", "work iphone (2)"],
        "  Work   iPhone  ",
      ),
    ).toBe("Work iPhone (3)");
  });

  it("strictly validates QR code data URIs and rejects unsafe schemes", () => {
    expect(isSafeQrDataUri(SAMPLE_SVG_QR)).toBe(true);
    expect(isSafeQrDataUri("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isSafeQrDataUri("javascript:alert(1)")).toBe(false);
    expect(isSafeQrDataUri("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isSafeQrDataUri("https://evil.example/qr.svg")).toBe(false);
    expect(isSafeQrDataUri(null)).toBe(false);
  });

  it("allows an admin with an active authenticator app to add a second authenticator app anytime", async () => {
    const existingFactor = {
      id: "11111111-1111-4111-8111-111111111111",
      friendly_name: "Primary iPhone",
      status: "verified" as const,
      created_at: "2026-01-01T00:00:00Z",
    };
    const newFactor = {
      id: "22222222-2222-4222-8222-222222222222",
      friendly_name: "Backup Authy",
      status: "verified" as const,
      created_at: "2026-01-02T00:00:00Z",
    };

    mfaMocks.listFactors
      .mockResolvedValueOnce({ data: { totp: [existingFactor] }, error: null })
      .mockResolvedValueOnce({ data: { totp: [existingFactor] }, error: null })
      .mockResolvedValueOnce({ data: { totp: [existingFactor, newFactor] }, error: null });

    mfaMocks.enroll.mockResolvedValueOnce({
      data: {
        id: newFactor.id,
        totp: {
          qr_code: SAMPLE_SVG_QR,
          secret: "JBSWY3DPEHPK3PXP",
          uri: "otpauth://totp/MovieStream",
        },
      },
      error: null,
    });
    mfaMocks.challenge.mockResolvedValueOnce({
      data: { id: "challenge-1" },
      error: null,
    });
    mfaMocks.verify.mockResolvedValueOnce({
      data: { access_token: "aal2-token" },
      error: null,
    });

    const onChanged = vi.fn();
    render(<AdminAuthenticatorManager mfaPolicyEnforced={true} onChanged={onChanged} />);

    // Existing app is listed and "Add Another Authenticator App" is available
    expect(await screen.findByText("Primary iPhone")).toBeTruthy();
    const removeBtn = screen.getByRole("button", { name: /remove/i }) as HTMLButtonElement;
    expect(removeBtn.disabled).toBe(true); // Cannot remove only app when MFA policy is enforced

    fireEvent.click(screen.getByRole("button", { name: /add another authenticator app/i }));

    const labelInput = await screen.findByLabelText(/authenticator label/i);
    fireEvent.change(labelInput, { target: { value: "Backup Authy" } });
    fireEvent.click(screen.getByRole("button", { name: /generate qr code/i }));

    await waitFor(() => {
      expect(mfaMocks.enroll).toHaveBeenCalledWith({
        factorType: "totp",
        friendlyName: "Backup Authy",
      });
    });

    expect(await screen.findByAltText("New Admin Authenticator QR code")).toBeTruthy();
    expect(screen.getByText("JBSWY3DPEHPK3PXP")).toBeTruthy();

    const codeInput = screen.getByLabelText(/6-digit code/i);
    fireEvent.change(codeInput, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: /verify & add app/i }));

    await waitFor(() => {
      expect(mfaMocks.verify).toHaveBeenCalledWith({
        factorId: newFactor.id,
        challengeId: "challenge-1",
        code: "123456",
      });
    });

    expect(mfaMocks.recordAdminMfaChangeFn).toHaveBeenCalledWith({
      data: {
        action: "enrolled",
        factorId: newFactor.id,
        friendlyName: "Backup Authy",
      },
    });
    expect(onChanged).toHaveBeenCalled();
    expect(await screen.findByText("Backup Authy")).toBeTruthy();
  });

  it("cleans up the unverified factor when enrollment is cancelled", async () => {
    mfaMocks.listFactors.mockResolvedValue({ data: { totp: [] }, error: null });
    mfaMocks.enroll.mockResolvedValueOnce({
      data: {
        id: "33333333-3333-4333-8333-333333333333",
        totp: { qr_code: SAMPLE_SVG_QR, secret: "ABCDEF123456" },
      },
      error: null,
    });

    render(<AdminAuthenticatorManager />);
    fireEvent.click(await screen.findByRole("button", { name: /set up authenticator app/i }));
    fireEvent.click(await screen.findByRole("button", { name: /generate qr code/i }));
    await screen.findByAltText("New Admin Authenticator QR code");

    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));

    await waitFor(() => {
      expect(mfaMocks.unenroll).toHaveBeenCalledWith({
        factorId: "33333333-3333-4333-8333-333333333333",
      });
    });
  });

  it("lets the admin choose between multiple enrolled authenticator apps in AdminMfaGate", async () => {
    const factors = [
      {
        id: "11111111-1111-4111-8111-111111111111",
        friendly_name: "Primary Phone",
        status: "verified" as const,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        friendly_name: "Backup Tablet",
        status: "verified" as const,
      },
    ];
    mfaMocks.listFactors.mockResolvedValueOnce({ data: { totp: factors }, error: null });
    mfaMocks.challenge.mockResolvedValueOnce({ data: { id: "ch-2" }, error: null });
    mfaMocks.verify.mockResolvedValueOnce({ data: { access_token: "aal2" }, error: null });

    const onVerified = vi.fn();
    render(<AdminMfaGate hasVerifiedMfa={true} onVerified={onVerified} />);

    const selector = (await screen.findByLabelText(/authenticator app/i)) as HTMLSelectElement;
    expect(selector.options).toHaveLength(2);

    fireEvent.change(selector, { target: { value: factors[1].id } });
    fireEvent.change(screen.getByLabelText(/6-digit authentication code/i), {
      target: { value: "654321" },
    });
    fireEvent.click(screen.getByRole("button", { name: /verify & continue/i }));

    await waitFor(() => {
      expect(mfaMocks.challenge).toHaveBeenCalledWith({ factorId: factors[1].id });
      expect(mfaMocks.verify).toHaveBeenCalledWith({
        factorId: factors[1].id,
        challengeId: "ch-2",
        code: "654321",
      });
      expect(onVerified).toHaveBeenCalled();
    });
  });

  it("validates recent email OTP AMR claims strictly and masks admin emails safely", async () => {
    const { hasRecentEmailOtpAmr, maskAdminEmailForDisplay } = await import(
      "@/lib/admin-auth.server"
    );
    const now = 1_800_000_000;

    expect(hasRecentEmailOtpAmr([{ method: "otp", timestamp: now - 120 }], now)).toBe(true);
    expect(hasRecentEmailOtpAmr([{ method: "magiclink", timestamp: now - 30 }], now)).toBe(true);
    expect(hasRecentEmailOtpAmr([{ method: "password", timestamp: now - 10 }], now)).toBe(false);
    expect(hasRecentEmailOtpAmr([{ method: "otp", timestamp: now - 900 }], now)).toBe(false);
    expect(hasRecentEmailOtpAmr([{ method: "otp", timestamp: now + 300 }], now)).toBe(false);
    expect(hasRecentEmailOtpAmr(null, now)).toBe(false);

    expect(maskAdminEmailForDisplay("creativestudioug@gmail.com")).toBe("cr***@gmail.com");
    expect(maskAdminEmailForDisplay("a@example.com")).toBe("a***@example.com");
    expect(maskAdminEmailForDisplay("")).toBe("your admin email");
  });

  it("allows a locked-out admin to recover via email OTP code and immediately enroll a new authenticator app", async () => {
    mfaMocks.listFactors
      .mockResolvedValueOnce({
        data: {
          totp: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              friendly_name: "Lost Phone",
              status: "verified",
            },
          ],
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: { totp: [] }, error: null });

    mfaMocks.enroll.mockResolvedValueOnce({
      data: {
        id: "44444444-4444-4444-8444-444444444444",
        totp: { qr_code: SAMPLE_SVG_QR, secret: "NEWSECRET999999" },
      },
      error: null,
    });

    render(
      <AdminMfaGate
        hasVerifiedMfa={true}
        adminEmail="creativestudioug@gmail.com"
        onVerified={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: /lost your authenticator app\? reset via email/i }),
    );
    fireEvent.click(await screen.findByRole("button", { name: /send verification email/i }));

    await waitFor(() => {
      expect(mfaMocks.requestAdminMfaRecoveryFn).toHaveBeenCalledTimes(1);
    });

    const otpInput = await screen.findByLabelText(/verification code from email/i);
    fireEvent.change(otpInput, { target: { value: "482910" } });
    fireEvent.click(
      screen.getByRole("button", { name: /verify code & reset authenticator/i }),
    );

    await waitFor(() => {
      expect(mfaMocks.completeAdminMfaRecoveryFn).toHaveBeenCalledWith({
        data: { mode: "otp", code: "482910" },
      });
    });

    // Transitions directly to new authenticator QR enrollment
    expect(await screen.findByAltText("Admin Authenticator QR code")).toBeTruthy();
    expect(screen.getByText("NEWSECRET999999")).toBeTruthy();
  });

  it("allows instant reset when the admin returns from a verified email recovery link", async () => {
    mfaMocks.listFactors.mockResolvedValue({ data: { totp: [] }, error: null });
    mfaMocks.enroll.mockResolvedValueOnce({
      data: {
        id: "55555555-5555-4555-8555-555555555555",
        totp: { qr_code: SAMPLE_SVG_QR, secret: "LINKSECRET8888" },
      },
      error: null,
    });

    render(
      <AdminMfaGate
        hasVerifiedMfa={true}
        hasRecentEmailOtp={true}
        adminEmail="creativestudioug@gmail.com"
        onVerified={vi.fn()}
      />,
    );

    const resetBtn = await screen.findByRole("button", {
      name: /reset lost authenticator & set up new app/i,
    });
    fireEvent.click(resetBtn);

    await waitFor(() => {
      expect(mfaMocks.completeAdminMfaRecoveryFn).toHaveBeenCalledWith({
        data: { mode: "email_link" },
      });
    });

    expect(await screen.findByAltText("Admin Authenticator QR code")).toBeTruthy();
    expect(screen.getByText("LINKSECRET8888")).toBeTruthy();
  });
});
