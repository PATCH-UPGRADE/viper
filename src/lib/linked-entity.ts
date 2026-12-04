/** The record a drawer is open on, for the lists of what links to it. */
export type LinkedEntity =
  | { assetId: string; vulnerabilityId?: undefined }
  | { vulnerabilityId: string; assetId?: undefined };
