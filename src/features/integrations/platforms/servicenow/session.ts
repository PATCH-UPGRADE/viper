import { createBasicAuthSession } from "../../core/basic-auth";
import type { Session, SessionInput } from "../../core/types";
import type { ServiceNowConfig, ServiceNowCreds } from "./config";

export const createServiceNowSession = ({
  config,
  creds,
}: SessionInput<ServiceNowConfig, ServiceNowCreds>): Session =>
  createBasicAuthSession({
    displayName: "ServiceNow",
    instanceUrl: config.instanceUrl,
    creds,
    timeoutMs: 30_000,
  });
