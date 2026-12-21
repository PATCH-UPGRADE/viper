// Client-safe: the integration create form reads this shape, so this file must
// not import anything server-only.

import { z } from "zod";
import {
  basicAuthCredentialSchema,
  httpsInstanceUrlSchema,
} from "../../core/basic-auth";

export const configSchema = z.object({
  instanceUrl: httpsInstanceUrlSchema("ServiceNow"),
});
export type ServiceNowConfig = z.infer<typeof configSchema>;

/** A ServiceNow user with read access to the synced table. */
export const credentialSchema = basicAuthCredentialSchema;
export type ServiceNowCreds = z.infer<typeof credentialSchema>;
