import { z } from "zod";
import { safeUrlSchema } from "@/lib/schemas";

export const configSchema = z.object({
  // Basic auth sends the password on every request, so plain http exposes it.
  instanceUrl: safeUrlSchema.refine((url) => /^https:\/\//i.test(url), {
    message: "The ORDR instance URL must use https",
  }),
  tenantGuid: z.string().trim().min(1),
});
export type OrdrConfig = z.infer<typeof configSchema>;

export const credentialSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});
export type OrdrCreds = z.infer<typeof credentialSchema>;
