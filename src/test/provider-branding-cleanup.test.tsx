import { describe, expect, it } from "vitest";
import { CATALOGUE_PROVIDERS } from "@/lib/content-preference";

const FORBIDDEN_PROVIDER_REGEX =
  /\b(munowatch|yocinema|softwatch|bunny\s*stream|axis\s*hd)\b/i;

describe("MovieStream UI provider branding cleanup", () => {
  it("exposes neutral catalogue preference labels and descriptions", () => {
    for (const meta of Object.values(CATALOGUE_PROVIDERS)) {
      expect(meta.title).not.toMatch(FORBIDDEN_PROVIDER_REGEX);
      expect(meta.shortLabel).not.toMatch(FORBIDDEN_PROVIDER_REGEX);
      expect(meta.providerName).not.toMatch(FORBIDDEN_PROVIDER_REGEX);
      expect(meta.providerLine).not.toMatch(FORBIDDEN_PROVIDER_REGEX);
      expect(meta.description).not.toMatch(FORBIDDEN_PROVIDER_REGEX);
      for (const highlight of meta.highlights) {
        expect(highlight).not.toMatch(FORBIDDEN_PROVIDER_REGEX);
      }
    }
  });
});
