import { describe, expect, it } from "vitest";
import {
  buildUserContactsCsv,
  buildUserContactsFilename,
  formatCsvCell,
} from "@/lib/csv-export";

describe("Admin User Contacts CSV Export", () => {
  it("builds a UTF-8 BOM CSV with Name and Phone Number columns", () => {
    const csv = buildUserContactsCsv([
      { full_name: "Sarah Namukasa", phone: "+256772123456" },
      { full_name: "David Okello", phone: "0701234567" },
    ]);

    expect(csv.startsWith("\uFEFFName,Phone Number\r\n")).toBe(true);
    expect(csv).toContain("Sarah Namukasa,+256772123456\r\n");
    expect(csv).toContain("David Okello,0701234567\r\n");
  });

  it("escapes commas, quotes, and newlines per RFC 4180", () => {
    const csv = buildUserContactsCsv([
      { full_name: 'Kato, "Junior"\nJr', phone: "+256 772 000 111" },
      { full_name: null, phone: null },
    ]);

    expect(csv).toContain('"Kato, ""Junior"" Jr",+256 772 000 111\r\n');
    expect(csv).toContain("\r\n,\r\n");
  });

  it("neutralizes CSV formula injection while keeping valid phone numbers intact", () => {
    expect(formatCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(formatCsvCell("@SUM(1+1)")).toBe("'@SUM(1+1)");
    expect(formatCsvCell("+1+1")).toBe("'+1+1");
    expect(formatCsvCell("-2+3")).toBe("'-2+3");
    expect(formatCsvCell("\t=1+1")).toBe("'=1+1");

    // Valid international phone numbers are preserved without corrupting digits
    expect(formatCsvCell("+256772123456", { allowSafePhonePrefix: true })).toBe("+256772123456");
    // Malicious formula disguised in phone field is still neutralized
    expect(formatCsvCell("+cmd|' /C calc'!A0", { allowSafePhonePrefix: true })).toBe(
      "'+cmd|' /C calc'!A0",
    );
    expect(formatCsvCell("=HYPERLINK(\"http://evil\")", { allowSafePhonePrefix: true })).toBe(
      "\"'=HYPERLINK(\"\"http://evil\"\")\"",
    );
  });

  it("generates descriptive date-stamped filenames", () => {
    const fixedDate = new Date("2026-12-20T05:00:00Z");
    expect(buildUserContactsFilename({ now: fixedDate })).toBe(
      "moviestream-contacts-2026-12-20.csv",
    );
    expect(
      buildUserContactsFilename({
        role: "admin",
        subscriptionStatus: "active",
        now: fixedDate,
      }),
    ).toBe("moviestream-admins-active-subscribers-contacts-2026-12-20.csv");
  });
});
