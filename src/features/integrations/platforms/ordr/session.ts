import { createBasicAuthSession } from "../../core/basic-auth";
import type { Session, SessionInput } from "../../core/types";
import type { OrdrConfig, OrdrCreds } from "./config";

/**
 * Only GET is allowed, because the ORDR API can also change devices and alarms.
 * The paging link comes from the response body, and a followed redirect can
 * leave the instance, so a redirect is an error.
 */
export const createOrdrSession = ({
  config,
  creds,
}: SessionInput<OrdrConfig, OrdrCreds>): Session =>
  createBasicAuthSession({
    displayName: "ORDR",
    instanceUrl: config.instanceUrl,
    creds,
    timeoutMs: 60_000,
    getOnly: true,
    query: { tenantGuid: config.tenantGuid },
    redirect: "error",
  });
