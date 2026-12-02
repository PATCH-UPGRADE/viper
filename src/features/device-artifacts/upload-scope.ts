import { VersionStatus } from "@/generated/prisma";
import type { MatchingLike } from "@/lib/device-matching";
import type { CanonicalRef } from "@/lib/markdown";
import { displayName } from "@/lib/markdown/device-group";

/**
 * Which devices a document uploaded from an asset applies to: the asset's
 * exact version, every version of its product, or every device of its
 * manufacturer. Each scope is one matching, so a document uploaded from one
 * asset shows on every asset the matching covers.
 */
export const UPLOAD_SCOPES = ["version", "product", "manufacturer"] as const;
export type UploadScope = (typeof UPLOAD_SCOPES)[number];

export type AssetScopeIdentity = {
  manufacturerId: string | null;
  productId: string | null;
  versionId: string | null;
};

export type ScopeMatching = {
  scope: UploadScope;
  matching: MatchingLike & { versionStatus: VersionStatus };
};

/**
 * The scopes an asset offers, each with the matching it stands for, narrowest
 * first as the dialog lists them. An asset with a version offers its version
 * and its product. One with a product but no version offers its product. One
 * with only a manufacturer offers the manufacturer. Every matching is KNOWN
 * with no range: the user chose the devices, so the matching is not a source
 * that left the version out.
 */
export function scopeMatchingsForAsset(
  asset: AssetScopeIdentity,
): ScopeMatching[] {
  const { manufacturerId, productId, versionId } = asset;
  if (!manufacturerId) return [];
  const base = {
    manufacturerId,
    versionRange: null,
    versionStatus: VersionStatus.KNOWN,
  };
  if (!productId) {
    return [
      {
        scope: "manufacturer",
        matching: { ...base, productId: null, versionId: null },
      },
    ];
  }
  const product: ScopeMatching = {
    scope: "product",
    matching: { ...base, productId, versionId: null },
  };
  if (!versionId) return [product];
  return [
    { scope: "version", matching: { ...base, productId, versionId } },
    product,
  ];
}

/** The scopes an asset offers, for the dialog's options. */
export function scopesForAsset(asset: AssetScopeIdentity): UploadScope[] {
  return scopeMatchingsForAsset(asset).map((pair) => pair.scope);
}

/**
 * The "Applies to" text of a matching in the asset drawer, in the words of the
 * upload dialog: "SOMATOM go.Top VA40 only", "All SOMATOM go.Top versions",
 * "All Siemens devices", or the product with its VERS range.
 */
export function appliesToLabel(matching: {
  manufacturer: CanonicalRef;
  product: CanonicalRef;
  version: CanonicalRef;
  versionRange: string | null;
}): string {
  if (!matching.product) {
    return `All ${displayName(matching.manufacturer) ?? "unknown"} devices`;
  }
  // A placeholder product name keeps the product-wide wording.
  const product = displayName(matching.product) ?? "unknown product";
  const version = displayName(matching.version);
  if (version) return `${product} ${version} only`;
  if (matching.versionRange) return `${product} ${matching.versionRange}`;
  return `All ${product} versions`;
}
