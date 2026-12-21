// Client-safe: platform config files import the schemas, and the integration
// create form reads those, so this file must not import anything server-only.

import { z } from "zod";
import { safeUrlSchema } from "@/lib/schemas";
import type { Session } from "./types";

/** Basic auth sends the password on every request, so plain http exposes it. */
export const httpsInstanceUrlSchema = (displayName: string) =>
  safeUrlSchema.refine((url) => /^https:\/\//i.test(url), {
    message: `The ${displayName} instance URL must use https`,
  });

/**
 * Not `authCredentialSchema`: that also accepts `None`, so a user can save an
 * integration with no credentials, and the platform refuses every request.
 */
export const basicAuthCredentialSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});
export type BasicAuthCreds = z.infer<typeof basicAuthCredentialSchema>;

interface BasicAuthSessionOptions {
  displayName: string;
  instanceUrl: string;
  creds: BasicAuthCreds;
  timeoutMs: number;
  /** Refuse every method but GET, for an API that we must only read. */
  getOnly?: boolean;
  /** Query parameters to set on every request. */
  query?: Record<string, string>;
  /** Wins over the caller's `init.redirect`. */
  redirect?: RequestRedirect;
}

/**
 * Basic auth needs no login exchange, so this adds the header and a timeout.
 *
 * A request takes a path, resolved against the instance URL. A URL on any other
 * origin is refused, so the credentials only ever go to the instance.
 */
export const createBasicAuthSession = ({
  displayName,
  instanceUrl,
  creds,
  timeoutMs,
  getOnly = false,
  query = {},
  redirect,
}: BasicAuthSessionOptions): Session => {
  const instanceOrigin = new URL(instanceUrl).origin;
  const authorization = `Basic ${Buffer.from(
    `${creds.username}:${creds.password}`,
  ).toString("base64")}`;

  return {
    async request(path: string, init?: RequestInit): Promise<Response> {
      const method = init?.method ?? "GET";
      if (getOnly && method.toUpperCase() !== "GET") {
        throw new Error(
          `Refusing to send a ${method} request to ${displayName}`,
        );
      }
      const url = new URL(path, instanceUrl);
      if (url.origin !== instanceOrigin) {
        throw new Error(
          `Refusing to send ${displayName} credentials to ${url.origin}, which is not the instance ${instanceOrigin}`,
        );
      }
      for (const [name, value] of Object.entries(query)) {
        url.searchParams.set(name, value);
      }
      return fetch(url, {
        ...init,
        ...(redirect ? { redirect } : {}),
        headers: {
          Accept: "application/json",
          Authorization: authorization,
          ...init?.headers,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    },
  };
};
