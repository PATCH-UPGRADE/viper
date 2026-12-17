import type { Session, SessionInput } from "../../core/types";
import type { OrdrConfig, OrdrCreds } from "./config";

const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Basic auth needs no login exchange, so this adds the header, the tenant, and
 * a timeout.
 *
 * The paging link comes from the response body, so a URL on any other origin is
 * refused: the credentials only ever go to the instance. Only GET is allowed,
 * because the ORDR API can also change devices and alarms.
 */
export const createOrdrSession = ({
  config,
  creds,
}: SessionInput<OrdrConfig, OrdrCreds>): Session => {
  const instanceOrigin = new URL(config.instanceUrl).origin;
  const authorization = `Basic ${Buffer.from(
    `${creds.username}:${creds.password}`,
  ).toString("base64")}`;

  return {
    async request(path: string, init?: RequestInit): Promise<Response> {
      const method = init?.method ?? "GET";
      if (method.toUpperCase() !== "GET") {
        throw new Error(`Refusing to send a ${method} request to ORDR`);
      }
      const url = new URL(path, config.instanceUrl);
      if (url.origin !== instanceOrigin) {
        throw new Error(
          `Refusing to send ORDR credentials to ${url.origin}, which is not the instance ${instanceOrigin}`,
        );
      }
      url.searchParams.set("tenantGuid", config.tenantGuid);
      return fetch(url, {
        ...init,
        // A followed redirect can leave the instance.
        redirect: "error",
        headers: {
          Accept: "application/json",
          Authorization: authorization,
          ...init?.headers,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    },
  };
};
