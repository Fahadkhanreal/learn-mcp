import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isPrivateOrReservedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }

  // IPv6 loopback / unique-local / link-local
  const clean = lower.replace(/^\[|\]$/g, "");
  if (
    clean === "::1" ||
    clean === "::" ||
    clean.startsWith("fe80:") ||
    clean.startsWith("fc") ||
    clean.startsWith("fd")
  ) {
    return true;
  }

  // IPv4 RFC 6890 special-use / private ranges
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Safe fetch transport for Client ID Metadata Documents (CIMD).
 * - Requires HTTPS and rejects private/reserved hosts
 * - Refuses HTTP redirects (301, 302, 303, 307, 308)
 * - Allows 304 Not Modified so Better Auth's cache revalidation works
 */
export function createSafeCimdFetch(
  fetchImpl: typeof fetch = fetch
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    );

    if (url.protocol !== "https:") {
      throw new Error(`CIMD metadata URL must use HTTPS: ${url.href}`);
    }

    if (isPrivateOrReservedHost(url.hostname)) {
      throw new Error(
        `CIMD metadata URL host is private or reserved: ${url.hostname}`
      );
    }

    const response = await fetchImpl(input, {
      ...init,
      redirect: "manual",
    });

    if (
      REDIRECT_STATUSES.has(response.status) ||
      response.type === "opaqueredirect"
    ) {
      throw new Error(
        `CIMD metadata fetch refused redirect (${response.status}) for ${url.href}`
      );
    }

    // 304 Not Modified is allowed through for If-None-Match revalidation
    return response;
  };
}

export const fetchClientMetadataResource = createSafeCimdFetch();
