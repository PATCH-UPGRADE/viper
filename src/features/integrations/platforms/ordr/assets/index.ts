import type { ResourceModule } from "../../../core/types";
import type { OrdrConfig, OrdrCreds } from "../config";
import {
  listChanged,
  type OrdrAssetItem,
  type OrdrDevice,
  toCanonical,
} from "./devices";
import { syncAssets } from "./sync";

export const assets: ResourceModule<
  OrdrAssetItem,
  OrdrDevice,
  OrdrConfig,
  OrdrCreds
> = {
  sync: syncAssets,
  listChanged,
  toCanonical,
  defaultSyncEvery: 86400,
};
