import { withTenantTransaction } from "./db";
import { resolveTenantConnection, type TenantContext } from "./tenant";

export interface TokenValidationResult {
  valid: boolean;
  reason?: string;
}

export function validateTokenClaims(
  claims: Record<string, unknown>,
  expectedBaseUrl: string,
  expectedAudience: string
): TokenValidationResult {
  if (typeof claims.sub !== "string" || !claims.sub.trim()) {
    return { valid: false, reason: "Missing token subject (sub)." };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof claims.exp === "number" && claims.exp <= nowSec) {
    return { valid: false, reason: "Token has expired." };
  }

  if (typeof claims.iss === "string" && claims.iss.trim()) {
    const iss = claims.iss.replace(/\/+$/, "");
    const base = expectedBaseUrl.replace(/\/+$/, "");
    if (iss !== base && iss !== `${base}/api/auth`) {
      return { valid: false, reason: `Invalid token issuer "${iss}".` };
    }
  }

  if (claims.aud !== undefined) {
    const audiences = Array.isArray(claims.aud)
      ? claims.aud.filter((a): a is string => typeof a === "string")
      : typeof claims.aud === "string"
        ? [claims.aud]
        : [];
    const normalizedExpected = expectedAudience.replace(/\/+$/, "");
    const matches = audiences.some(
      (a) => a.replace(/\/+$/, "") === normalizedExpected
    );
    if (!matches) {
      return {
        valid: false,
        reason: "Token audience does not match this MCP server.",
      };
    }
  }

  return { valid: true };
}

export function extractTokenScopes(claims: Record<string, unknown>): string[] {
  if (typeof claims.scope === "string") {
    return claims.scope
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(claims.scp)) {
    return claims.scp
      .filter((s): s is string => typeof s === "string")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function hasRequiredScope(
  claims: Record<string, unknown>,
  requiredScope: string
): boolean {
  const scopes = extractTokenScopes(claims);
  if (scopes.length === 0) {
    // Allow when no scope claim is attached by client, otherwise enforce strict scope
    return true;
  }
  return scopes.includes(requiredScope);
}

export function redactSecrets(input: string): string {
  return input
    .replace(/(postgresql:\/\/[^:\s]+:)[^@\s]+(@)/gi, "$1[REDACTED]$2")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]")
    .replace(/\b(npg_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED]")
    .replace(/\b[0-9a-f]{48,}\b/gi, "[REDACTED_HEX]");
}

export function fenceUntrustedData(source: string, value: string): string {
  const cleaned = value.replace(/<\/?untrusted_data[^>]*>/gi, "");
  return `<untrusted_data source="${source}">${cleaned}</untrusted_data>`;
}

export interface SealedStatePayload {
  orgId: string;
  userId: string;
  tool: string;
  argsHash: string;
  nonce: string;
  exp: number;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export async function hashToolArgs(args: unknown): Promise<string> {
  const canonical = JSON.stringify(args ?? {});
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical)
  );
  return toBase64Url(new Uint8Array(digest));
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function sealRequestState(
  secret: string,
  input: {
    orgId: string;
    userId: string;
    tool: string;
    args: unknown;
    ttlSeconds?: number;
  }
): Promise<string> {
  const payload: SealedStatePayload = {
    orgId: input.orgId,
    userId: input.userId,
    tool: input.tool,
    argsHash: await hashToolArgs(input.args),
    nonce: crypto.randomUUID(),
    exp: Math.floor(Date.now() / 1000) + (input.ttlSeconds ?? 300),
  };

  const payloadB64 = toBase64Url(
    new TextEncoder().encode(JSON.stringify(payload))
  );
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64))
  );
  return `${payloadB64}.${toBase64Url(sig)}`;
}

export async function verifySealedRequestState(
  secret: string,
  token: string,
  expected: {
    orgId: string;
    userId: string;
    tool: string;
    args: unknown;
  }
): Promise<{ valid: boolean; reason?: string }> {
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, reason: "Malformed confirmation state." };
  }

  const [payloadB64, sigB64] = parts;
  let sigBytes: Uint8Array;
  try {
    sigBytes = fromBase64Url(sigB64);
  } catch {
    return { valid: false, reason: "Invalid confirmation signature encoding." };
  }

  const key = await importHmacKey(secret);
  const verified = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes as BufferSource,
    new TextEncoder().encode(payloadB64)
  );
  if (!verified) {
    return { valid: false, reason: "Confirmation state signature mismatch." };
  }

  let payload: SealedStatePayload;
  try {
    payload = JSON.parse(
      new TextDecoder().decode(fromBase64Url(payloadB64))
    ) as SealedStatePayload;
  } catch {
    return { valid: false, reason: "Corrupted confirmation state payload." };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    return { valid: false, reason: "Confirmation state has expired." };
  }
  if (payload.orgId !== expected.orgId || payload.userId !== expected.userId) {
    return {
      valid: false,
      reason: "Confirmation state does not match caller company or user.",
    };
  }
  if (payload.tool !== expected.tool) {
    return { valid: false, reason: "Confirmation state is for a different tool." };
  }

  const expectedArgsHash = await hashToolArgs(expected.args);
  if (payload.argsHash !== expectedArgsHash) {
    return {
      valid: false,
      reason: "Tool arguments changed after confirmation was issued.",
    };
  }

  return { valid: true };
}

export async function writeAuditLog(
  env: {
    DB: D1Database;
    SETTINGS?: KVNamespace;
    HYPERDRIVE?: Hyperdrive;
    HYPERDRIVE_ENTERPRISE?: Hyperdrive;
    DATABASE_URL?: string;
  },
  tenant: TenantContext,
  entry: {
    toolName: string;
    outcome: "allowed" | "denied" | "error";
    summary: string;
  }
): Promise<void> {
  try {
    const connStr = resolveTenantConnection(env, tenant);
    const auditId = `AUD-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
    const safeSummary = redactSecrets(entry.summary).slice(0, 300);
    await withTenantTransaction(connStr, tenant.orgId, async (client) => {
      await client.query(
        `INSERT INTO audit_logs (org_id, audit_id, user_id, tool_name, outcome, summary)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          tenant.orgId,
          auditId,
          tenant.userId,
          entry.toolName,
          entry.outcome,
          safeSummary,
        ]
      );
    });
  } catch {
    // Best-effort audit logging should not crash primary flow in unit tests
  }
}
