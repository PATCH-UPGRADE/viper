const MAC_IN_PAIRS = /^[0-9a-f]{2}([:-])[0-9a-f]{2}(\1[0-9a-f]{2}){4}$/i;
const MAC_IN_DOTTED_GROUPS = /^[0-9a-f]{4}(\.[0-9a-f]{4}){2}$/i;
const MAC_SEPARATORS = /[:.-]/g;
const TWO_HEX_DIGITS = /.{2}/g;
const FOUR_HEX_DIGITS = /.{4}/g;

export const isValidMac = (value: string): boolean =>
  MAC_IN_PAIRS.test(value) || MAC_IN_DOTTED_GROUPS.test(value);

export const normalizeMac = (validMac: string): string => {
  const hexDigits = validMac.replace(MAC_SEPARATORS, "").toUpperCase();
  const pairs = hexDigits.match(TWO_HEX_DIGITS) ?? [];
  return pairs.join(":");
};

/** One form for every spelling of an address. A value that isn't one stays, in uppercase. */
export const canonicalMac = (value: string): string => {
  const trimmed = value.trim();
  return isValidMac(trimmed) ? normalizeMac(trimmed) : trimmed.toUpperCase();
};

/** The ways that a source can write a MAC address, from its `AA:BB:...` form. */
export const macSpellings = (normalizedMac: string): string[] => {
  const hexDigits = normalizedMac.replaceAll(":", "");
  const dottedGroups = hexDigits.match(FOUR_HEX_DIGITS) ?? [];
  return [
    normalizedMac,
    normalizedMac.replaceAll(":", "-"),
    dottedGroups.join("."),
  ];
};
