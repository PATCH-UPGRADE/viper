const PLACEHOLDERS = new Set(["n/a", "na", "none", "unknown", "-"]);

/** The trimmed text, or null for a blank or a placeholder such as "N/A". */
export const knownText = (raw: string | null | undefined): string | null => {
  const trimmed = raw?.trim();
  if (!trimmed || PLACEHOLDERS.has(trimmed.toLowerCase())) return null;
  return trimmed;
};

export const normalizeSerial = (
  raw: string | null | undefined,
): string | null => {
  const serial = knownText(raw);
  return serial === "0" ? null : serial;
};

export function computeWeakSerials(
  items: ReadonlyArray<{ serialNumber: string | null }>,
): Set<string> {
  const seen = new Set<string>();
  const weak = new Set<string>();
  for (const item of items) {
    if (!item.serialNumber) continue;
    if (seen.has(item.serialNumber)) weak.add(item.serialNumber);
    seen.add(item.serialNumber);
  }
  return weak;
}
