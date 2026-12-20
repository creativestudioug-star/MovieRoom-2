// RFC 4180 CSV serialization helpers for Admin contact exports.
// Includes spreadsheet formula-injection protection while preserving valid phone numbers.

export type UserContactCsvRow = {
  full_name: string | null;
  phone: string | null;
};

// Matches standard phone formats (e.g., "+256772123456", "+256 772 123 456", "0772-123-456")
// containing only digits, spaces, hyphens, parentheses, and at most one leading "+".
const SAFE_PHONE_RE = /^\+?[0-9][0-9\s\-()]{3,24}$/;

// Characters that Excel / Google Sheets / Calc can interpret as formula starters.
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

/**
 * Neutralizes spreadsheet formula injection (CSV injection) and escapes a cell per RFC 4180.
 */
export function formatCsvCell(
  rawValue: string | null | undefined,
  options?: { allowSafePhonePrefix?: boolean },
): string {
  const cleaned = (rawValue ?? "").replace(/\r\n/g, " ").replace(/[\r\n]/g, " ").trim();
  if (!cleaned) return "";

  let safe = cleaned;
  const isSafePhone = Boolean(options?.allowSafePhonePrefix && SAFE_PHONE_RE.test(cleaned));
  if (!isSafePhone && FORMULA_PREFIX_RE.test(cleaned)) {
    safe = `'${cleaned}`;
  }

  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Builds a UTF-8 BOM-prefixed CSV file containing user names and phone numbers.
 */
export function buildUserContactsCsv(rows: readonly UserContactCsvRow[]): string {
  const lines: string[] = ["Name,Phone Number"];
  for (const row of rows) {
    const name = formatCsvCell(row.full_name);
    const phone = formatCsvCell(row.phone, { allowSafePhonePrefix: true });
    lines.push(`${name},${phone}`);
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

/**
 * Generates a clean, date-stamped CSV filename reflecting any active subscription/role filter.
 */
export function buildUserContactsFilename(options?: {
  role?: "all" | "admin" | "user";
  subscriptionStatus?: "all" | "active";
  now?: Date;
}): string {
  const datePart = (options?.now ?? new Date()).toISOString().slice(0, 10);
  const parts = ["moviestream"];
  if (options?.role === "admin") parts.push("admins");
  if (options?.subscriptionStatus === "active") parts.push("active-subscribers");
  parts.push("contacts", datePart);
  return `${parts.join("-")}.csv`;
}
