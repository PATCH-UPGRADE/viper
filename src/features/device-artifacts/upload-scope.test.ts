import { describe, expect, it } from "vitest";
import {
  appliesToLabel,
  scopeMatchingsForAsset,
  scopesForAsset,
} from "./upload-scope";

const ref = (name: string) => ({ canonicalDisplayName: name });

describe("scopesForAsset", () => {
  it("narrowest first, and only what the asset has", () => {
    const full = { manufacturerId: "m", productId: "p", versionId: "v" };
    expect(scopesForAsset(full)).toEqual(["version", "product"]);
    expect(scopesForAsset({ ...full, versionId: null })).toEqual(["product"]);
    expect(
      scopesForAsset({ ...full, productId: null, versionId: null }),
    ).toEqual(["manufacturer"]);
    expect(
      scopesForAsset({
        manufacturerId: null,
        productId: null,
        versionId: null,
      }),
    ).toEqual([]);
  });
});

describe("scopeMatchingsForAsset", () => {
  const full = { manufacturerId: "m", productId: "p", versionId: "v" };

  it("drops the ids below the scope and is always KNOWN", () => {
    expect(scopeMatchingsForAsset(full)).toEqual([
      {
        scope: "version",
        matching: {
          manufacturerId: "m",
          productId: "p",
          versionId: "v",
          versionRange: null,
          versionStatus: "KNOWN",
        },
      },
      {
        scope: "product",
        matching: {
          manufacturerId: "m",
          productId: "p",
          versionId: null,
          versionRange: null,
          versionStatus: "KNOWN",
        },
      },
    ]);
  });

  it("offers the manufacturer alone when there is no product", () => {
    expect(
      scopeMatchingsForAsset({ ...full, productId: null, versionId: null }),
    ).toEqual([
      {
        scope: "manufacturer",
        matching: {
          manufacturerId: "m",
          productId: null,
          versionId: null,
          versionRange: null,
          versionStatus: "KNOWN",
        },
      },
    ]);
  });
});

describe("appliesToLabel", () => {
  const base = { manufacturer: ref("Siemens"), product: ref("SOMATOM go.Top") };

  it("names the version, the range, the product, or the manufacturer", () => {
    expect(
      appliesToLabel({ ...base, version: ref("VA40"), versionRange: null }),
    ).toBe("SOMATOM go.Top VA40 only");
    expect(
      appliesToLabel({
        ...base,
        version: null,
        versionRange: "vers:semver/>=1",
      }),
    ).toBe("SOMATOM go.Top vers:semver/>=1");
    expect(appliesToLabel({ ...base, version: null, versionRange: null })).toBe(
      "All SOMATOM go.Top versions",
    );
    expect(
      appliesToLabel({
        manufacturer: ref("Siemens"),
        product: null,
        version: null,
        versionRange: null,
      }),
    ).toBe("All Siemens devices");
  });

  it("keeps the product wording for a '-' placeholder product name", () => {
    expect(
      appliesToLabel({
        ...base,
        product: ref("-"),
        version: null,
        versionRange: null,
      }),
    ).toBe("All unknown product versions");
  });
});
