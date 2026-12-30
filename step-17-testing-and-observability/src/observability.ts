import { redactSecrets } from "./security";
import type { TenantContext } from "./tenant";

export type LogLevel = "info" | "warn" | "error";

export interface StructuredLogFields {
  requestId?: string;
  orgId?: string;
  userId?: string;
  tool?: string;
  durationMs?: number;
  outcome?: "ok" | "error" | "denied";
  detail?: string;
}

export function logStructured(
  level: LogLevel,
  event: string,
  fields: StructuredLogFields
): void {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...fields,
    detail: fields.detail ? redactSecrets(fields.detail).slice(0, 300) : undefined,
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export async function traceToolCall<T>(
  tenant: Pick<TenantContext, "requestId" | "orgId" | "userId">,
  toolName: string,
  fn: () => Promise<T>
): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await fn();
    logStructured("info", "mcp.tool.completed", {
      requestId: tenant.requestId,
      orgId: tenant.orgId,
      userId: tenant.userId,
      tool: toolName,
      durationMs: Date.now() - startedAt,
      outcome: "ok",
    });
    return result;
  } catch (err) {
    logStructured("error", "mcp.tool.failed", {
      requestId: tenant.requestId,
      orgId: tenant.orgId,
      userId: tenant.userId,
      tool: toolName,
      durationMs: Date.now() - startedAt,
      outcome: "error",
      detail: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
