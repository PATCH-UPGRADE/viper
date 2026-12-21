import { z } from "zod";
import {
  basicAuthCredentialSchema,
  httpsInstanceUrlSchema,
} from "../../core/basic-auth";

export const configSchema = z.object({
  instanceUrl: httpsInstanceUrlSchema("ORDR"),
  tenantGuid: z.string().trim().min(1),
});
export type OrdrConfig = z.infer<typeof configSchema>;

export const credentialSchema = basicAuthCredentialSchema;
export type OrdrCreds = z.infer<typeof credentialSchema>;
