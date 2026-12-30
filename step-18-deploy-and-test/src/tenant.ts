export type IsolationTier = "shared" | "dedicated";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: IsolationTier;
  requestId: string;
}

/**
 * Carried on every queue message, Workflow run, task, and event in later steps.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface CompanySettings {
  tier: IsolationTier;
  currency: "USD" | "PKR";
  maxOrderItems: number;
  allowOrderCreation: boolean;
  updatedAt: string;
}

export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  tier: "shared",
  currency: "USD",
  maxOrderItems: 20,
  allowOrderCreation: true,
  updatedAt: "1970-01-01T00:00:00.000Z",
};

/**
 * Builds a tenant-scoped KV or cache key: `org:<orgId>:<parts...>`.
 */
export function tenantKey(orgId: string, ...parts: string[]): string {
  if (!orgId.trim()) {
    throw new Error("orgId is required for tenantKey.");
  }
  return ["org", orgId, ...parts.map((p) => p.trim()).filter(Boolean)].join(":");
}

/**
 * Builds a tenant-scoped Durable Object name: `org:<orgId>:<parts...>`.
 */
export function tenantObjectName(orgId: string, ...parts: string[]): string {
  return tenantKey(orgId, ...parts);
}

export function toTenantEnvelope(tenant: TenantContext): TenantEnvelope {
  return {
    orgId: tenant.orgId,
    userId: tenant.userId,
    requestId: tenant.requestId,
  };
}

export interface TenantEnv {
  DB: D1Database;
  SETTINGS?: KVNamespace;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
}

export async function getCompanySettings(
  env: TenantEnv,
  orgId: string
): Promise<CompanySettings> {
  if (!env.SETTINGS) {
    return { ...DEFAULT_COMPANY_SETTINGS };
  }
  const stored = await env.SETTINGS.get<Partial<CompanySettings>>(
    tenantKey(orgId, "settings"),
    "json"
  );
  return {
    ...DEFAULT_COMPANY_SETTINGS,
    ...stored,
  };
}

/**
 * Resolves the caller's TenantContext from the verified token's `userId`
 * and a live D1 `member` lookup on every request (never from tool inputs).
 */
export async function resolveTenantContext(
  env: TenantEnv,
  userId: string,
  activeOrgId?: string
): Promise<TenantContext | null> {
  const row = activeOrgId
    ? await env.DB.prepare(
        "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
      )
        .bind(userId, activeOrgId)
        .first<{ organizationId: string; role: string }>()
    : await env.DB.prepare(
        "SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1"
      )
        .bind(userId)
        .first<{ organizationId: string; role: string }>();

  if (!row) {
    return null;
  }

  const settings = await getCompanySettings(env, row.organizationId);
  return {
    orgId: row.organizationId,
    userId,
    role: row.role,
    tier: settings.tier,
    requestId: crypto.randomUUID(),
  };
}

/**
 * Routes shared-tier companies to the shared Hyperdrive + RLS database,
 * and dedicated-tier (enterprise) companies to their dedicated Hyperdrive config.
 */
export function resolveTenantConnection(
  env: TenantEnv,
  tenant: TenantContext
): string {
  if (tenant.tier === "dedicated" && env.HYPERDRIVE_ENTERPRISE?.connectionString) {
    return env.HYPERDRIVE_ENTERPRISE.connectionString;
  }
  const shared = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!shared) {
    throw new Error("Neither HYPERDRIVE nor DATABASE_URL is configured.");
  }
  return shared;
}
