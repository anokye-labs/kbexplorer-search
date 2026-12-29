/**
 * Browser-facing request policy for the localhost search service.
 *
 * The service has no authentication, so any web page open in the user's browser
 * could otherwise read a private index. Two checks prevent that:
 *
 *  - `Origin`: browsers send it on every cross-origin read. Only loopback
 *    origins and explicitly allowed ones are accepted. Requests without an
 *    `Origin` (curl, Node clients) are not browser cross-origin reads.
 *  - `Host`: DNS rebinding makes a hostile page same-origin with the service,
 *    but the browser still sends the hostile name in `Host`. An IP literal
 *    can't be rebound, so only names need to be known in advance.
 */

import { isIP } from 'node:net';

export interface RequestPolicy {
  /** Exact origins allowed besides loopback, e.g. `https://kb.example.com`. */
  allowedOrigins?: string[];
  /** Host names allowed besides loopback and IP literals, e.g. `search.example.com`. */
  allowedHosts?: string[];
}

export interface RequestGuard {
  isAllowedOrigin(origin: string): boolean;
  isAllowedHost(hostHeader: string | undefined): boolean;
}

/** Drop the brackets the URL parser keeps around an IPv6 host. */
function bareHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '');
}

function isLoopbackHostname(hostname: string): boolean {
  const name = bareHostname(hostname);
  return name === 'localhost' || name === '127.0.0.1' || name === '::1';
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Parse an `http(s)` origin with nothing after the host and port. */
function parseOrigin(value: string): URL | undefined {
  if (/[\u0000-\u0020\u007f]/.test(value) || !/^https?:\/\/[^/?#\\]+\/?$/i.test(value)) {
    return undefined;
  }
  const url = parseUrl(value);
  if (!url || !/^https?:$/.test(url.protocol)) return undefined;
  const hasExtra = url.username || url.password || url.pathname !== '/' || url.search || url.hash;
  return hasExtra ? undefined : url;
}

/** Parse a `Host` header value (`name`, `name:port`, `[v6]:port`) to its hostname. */
function parseHost(value: string): string | undefined {
  if (/[/?#@\\\s]/.test(value)) return undefined;
  return parseUrl(`http://${value}`)?.hostname;
}

/** Build the guard. Throws when a configured origin or host is malformed. */
export function createRequestGuard(policy: RequestPolicy = {}): RequestGuard {
  const origins = new Set(
    (policy.allowedOrigins ?? []).map((value) => {
      const url = parseOrigin(value);
      if (!url) {
        throw new Error(
          `Invalid allowed origin "${value}". Use a full origin such as https://kb.example.com.`,
        );
      }
      return url.origin;
    }),
  );
  const hosts = new Set(
    (policy.allowedHosts ?? []).map((value) => {
      const hostname = parseHost(value);
      if (!hostname) {
        throw new Error(
          `Invalid allowed host "${value}". Use a host name such as search.example.com.`,
        );
      }
      return hostname;
    }),
  );

  return {
    isAllowedOrigin(origin) {
      const url = parseOrigin(origin);
      if (!url) return false;
      return isLoopbackHostname(url.hostname) || origins.has(url.origin);
    },
    isAllowedHost(hostHeader) {
      const hostname = parseHost(hostHeader ?? '');
      if (!hostname) return false;
      return (
        isLoopbackHostname(hostname) || isIP(bareHostname(hostname)) !== 0 || hosts.has(hostname)
      );
    },
  };
}
