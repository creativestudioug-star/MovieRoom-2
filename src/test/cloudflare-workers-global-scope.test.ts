import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";

describe("Cloudflare Workers global-scope SSR safety", () => {
  it("does not invoke randomBytes, randomUUID, timers, or fetch at module evaluation time", async () => {
    vi.resetModules();

    const randomBytesSpy = vi.spyOn(crypto, "randomBytes");
    const randomUuidSpy = vi.spyOn(crypto, "randomUUID");
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      const devicesMod = await import("@/lib/devices.server");
      const localStoreMod = await import("@/integrations/supabase/local-store.server");
      await import("@/server");

      expect(randomBytesSpy).not.toHaveBeenCalled();
      expect(randomUuidSpy).not.toHaveBeenCalled();
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      // Verify lazy secret initialization still works at request scope
      const swapToken = devicesMod.createDeviceSwapToken("user-123");
      expect(devicesMod.verifyDeviceSwapToken(swapToken)).toEqual({ userId: "user-123" });

      const localToken = localStoreMod.createLocalToken({
        id: "user-123",
        email: "user@example.com",
      });
      const verified = localStoreMod.verifyLocalToken(localToken);
      expect(verified?.sub).toBe("user-123");
      expect(verified?.email).toBe("user@example.com");
    } finally {
      randomBytesSpy.mockRestore();
      randomUuidSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      setIntervalSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});
