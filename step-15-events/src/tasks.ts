import { withTenantTransaction } from "./db";
import {
  SalesReportWorkflow,
  type LargeReportConfirmPayload,
  type SalesReportParams,
} from "./sales-report-workflow";
import {
  resolveTenantConnection,
  resolveTenantContext,
  toTenantEnvelope,
  type TenantContext,
} from "./tenant";

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface McpTaskRecord {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttl: number | null;
  pollInterval?: number;
  _meta?: {
    progressPct?: number;
    currentStep?: string;
    periodDays?: number;
  };
}

export interface SalesReportRow {
  report_id: string;
  created_by_user_id: string;
  period_days: number;
  current_step: string;
  status: string;
  progress_pct: number;
  status_message: string;
  total_orders: number;
  total_revenue_usd: string;
  summary_json: unknown;
  refusal_reason: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskStore {
  createTask(input: {
    orgId: string;
    reportId: string;
    userId: string;
    periodDays: number;
    status: string;
    progressPct: number;
    statusMessage: string;
  }): Promise<SalesReportRow>;
  getTask(orgId: string, taskId: string, userId: string): Promise<SalesReportRow | null>;
  updateTaskState(input: {
    orgId: string;
    taskId: string;
    userId: string;
    status: string;
    currentStep: string;
    statusMessage: string;
    refusalReason?: string | null;
  }): Promise<SalesReportRow | null>;
  listTasks(orgId: string, userId: string): Promise<SalesReportRow[]>;
}

export interface TasksEnv {
  DB: D1Database;
  SETTINGS?: KVNamespace;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
  SALES_REPORT_WORKFLOW?: Workflow<SalesReportParams>;
  taskStore?: TaskStore;
}

function getTaskStore(env: TasksEnv, tenant: TenantContext): TaskStore {
  if (env.taskStore) {
    return env.taskStore;
  }
  const connStr = resolveTenantConnection(env, tenant);
  return {
    async createTask(input) {
      return withTenantTransaction(connStr, input.orgId, async (client) => {
        const res = await client.query<SalesReportRow>(
          `INSERT INTO sales_reports (
             org_id, report_id, created_by_user_id, period_days,
             current_step, status, progress_pct, status_message
           )
           VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7)
           RETURNING report_id, created_by_user_id, period_days, current_step, status,
                     progress_pct, status_message, total_orders, total_revenue_usd,
                     summary_json, refusal_reason, error_message, created_at, updated_at`,
          [
            input.orgId,
            input.reportId,
            input.userId,
            input.periodDays,
            input.status,
            input.progressPct,
            input.statusMessage,
          ]
        );
        return res.rows[0];
      });
    },
    async getTask(orgId, taskId, userId) {
      return withTenantTransaction(connStr, orgId, async (client) => {
        const res = await client.query<SalesReportRow>(
          `SELECT report_id, created_by_user_id, period_days, current_step, status,
                  progress_pct, status_message, total_orders, total_revenue_usd,
                  summary_json, refusal_reason, error_message, created_at, updated_at
           FROM sales_reports
           WHERE org_id = $1 AND report_id = $2 AND created_by_user_id = $3`,
          [orgId, taskId, userId]
        );
        return res.rows[0] ?? null;
      });
    },
    async updateTaskState(input) {
      return withTenantTransaction(connStr, input.orgId, async (client) => {
        const res = await client.query<SalesReportRow>(
          `UPDATE sales_reports
           SET status = $4,
               current_step = $5,
               status_message = $6,
               refusal_reason = COALESCE($7, refusal_reason),
               updated_at = NOW()
           WHERE org_id = $1 AND report_id = $2 AND created_by_user_id = $3
           RETURNING report_id, created_by_user_id, period_days, current_step, status,
                     progress_pct, status_message, total_orders, total_revenue_usd,
                     summary_json, refusal_reason, error_message, created_at, updated_at`,
          [
            input.orgId,
            input.taskId,
            input.userId,
            input.status,
            input.currentStep,
            input.statusMessage,
            input.refusalReason ?? null,
          ]
        );
        return res.rows[0] ?? null;
      });
    },
    async listTasks(orgId, userId) {
      return withTenantTransaction(connStr, orgId, async (client) => {
        const res = await client.query<SalesReportRow>(
          `SELECT report_id, created_by_user_id, period_days, current_step, status,
                  progress_pct, status_message, total_orders, total_revenue_usd,
                  summary_json, refusal_reason, error_message, created_at, updated_at
           FROM sales_reports
           WHERE org_id = $1 AND created_by_user_id = $2
           ORDER BY created_at DESC
           LIMIT 20`,
          [orgId, userId]
        );
        return res.rows;
      });
    },
  };
}

export function mapReportStatusToMcpTaskStatus(dbStatus: string): McpTaskStatus {
  switch (dbStatus) {
    case "input_required":
      return "input_required";
    case "published":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "refused":
    case "failed":
      return "failed";
    default:
      return "working";
  }
}

export function toMcpTask(row: SalesReportRow): McpTaskRecord {
  const status = mapReportStatusToMcpTaskStatus(row.status);
  const statusMessage =
    row.refusal_reason ||
    row.error_message ||
    row.status_message ||
    `Step: ${row.current_step}`;

  return {
    taskId: row.report_id,
    status,
    statusMessage,
    createdAt: new Date(row.created_at).toISOString(),
    lastUpdatedAt: new Date(row.updated_at).toISOString(),
    ttl: 24 * 60 * 60 * 1000,
    pollInterval: 3000,
    _meta: {
      progressPct: row.progress_pct,
      currentStep: row.current_step,
      periodDays: row.period_days,
    },
  };
}

export async function startReportTask(
  env: TasksEnv,
  tenant: TenantContext,
  periodDays: number
): Promise<McpTaskRecord> {
  if (!env.SALES_REPORT_WORKFLOW) {
    throw new Error("Sales report Workflow is not configured on this environment.");
  }

  const reportId = `RPT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const initialStatus = periodDays > 365 ? "input_required" : "running";
  const initialMessage =
    periodDays > 365
      ? `Report covers ${periodDays} days (> 365). Confirmation required via tasks/update.`
      : "Sales report task started.";
  const initialProgress = periodDays > 365 ? 20 : 10;

  const store = getTaskStore(env, tenant);
  const row = await store.createTask({
    orgId: tenant.orgId,
    reportId,
    userId: tenant.userId,
    periodDays,
    status: initialStatus,
    progressPct: initialProgress,
    statusMessage: initialMessage,
  });

  await env.SALES_REPORT_WORKFLOW.create({
    id: reportId,
    params: {
      reportId,
      periodDays,
      tenant: toTenantEnvelope(tenant),
    },
  });

  return toMcpTask(row);
}

export async function getReportTaskRow(
  env: TasksEnv,
  tenant: TenantContext,
  taskId: string
): Promise<SalesReportRow | null> {
  return getTaskStore(env, tenant).getTask(tenant.orgId, taskId, tenant.userId);
}

export async function cancelReportTask(
  env: TasksEnv,
  tenant: TenantContext,
  taskId: string
): Promise<McpTaskRecord | null> {
  const existing = await getReportTaskRow(env, tenant, taskId);
  if (!existing) {
    return null;
  }

  if (env.SALES_REPORT_WORKFLOW) {
    try {
      const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
      await instance.terminate();
    } catch {
      // Instance may already be terminated or absent in unit tests
    }
  }

  const updated = await getTaskStore(env, tenant).updateTaskState({
    orgId: tenant.orgId,
    taskId,
    userId: tenant.userId,
    status: "cancelled",
    currentStep: "cancelled",
    statusMessage: "Task cancelled by user.",
  });

  return updated ? toMcpTask(updated) : null;
}

export async function updateReportTask(
  env: TasksEnv,
  tenant: TenantContext,
  taskId: string,
  input: { confirm?: boolean }
): Promise<McpTaskRecord | null> {
  const existing = await getReportTaskRow(env, tenant, taskId);
  if (!existing) {
    return null;
  }

  const liveMember = await resolveTenantContext(env, tenant.userId, tenant.orgId);
  if (!liveMember) {
    if (env.SALES_REPORT_WORKFLOW) {
      try {
        const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
        await instance.terminate();
      } catch {
        // Ignore if not running
      }
    }
    const cancelled = await getTaskStore(env, tenant).updateTaskState({
      orgId: tenant.orgId,
      taskId,
      userId: tenant.userId,
      status: "cancelled",
      currentStep: "cancelled",
      statusMessage: "User membership was revoked while waiting for confirmation.",
      refusalReason: "User membership was revoked while waiting for confirmation.",
    });
    return cancelled ? toMcpTask(cancelled) : null;
  }

  const confirm = Boolean(input.confirm);
  if (env.SALES_REPORT_WORKFLOW) {
    const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
    const payload: LargeReportConfirmPayload = {
      confirmedByUserId: tenant.userId,
      confirmedByOrgId: tenant.orgId,
      confirm,
    };
    await instance.sendEvent({
      type: "large-report-confirm",
      payload,
    });
  }

  const updated = await getTaskStore(env, liveMember).updateTaskState({
    orgId: tenant.orgId,
    taskId,
    userId: tenant.userId,
    status: confirm ? "running" : "cancelled",
    currentStep: confirm ? "reading_sales_data" : "cancelled",
    statusMessage: confirm
      ? "Confirmation received. Resuming report."
      : "Cancelled by user at confirmation.",
  });

  return updated ? toMcpTask(updated) : null;
}

export async function listReportTasks(
  env: TasksEnv,
  tenant: TenantContext
): Promise<McpTaskRecord[]> {
  const rows = await getTaskStore(env, tenant).listTasks(tenant.orgId, tenant.userId);
  return rows.map(toMcpTask);
}

function jsonRpcResult(id: string | number | null, result: unknown): Response {
  return Response.json({
    jsonrpc: "2.0",
    id,
    result,
  });
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string
): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    },
    { status: 200 }
  );
}

export async function handleMcpTaskJsonRpc(
  request: Request,
  env: TasksEnv,
  tenant: TenantContext
): Promise<Response | null> {
  if (request.method !== "POST") {
    return null;
  }

  let body: {
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  };
  try {
    const raw = await request.clone().text();
    body = JSON.parse(raw);
  } catch {
    return null;
  }

  const rpcId = body.id ?? null;
  const method = body.method;
  const params = body.params ?? {};

  if (
    method === "tools/call" &&
    params.name === "generate_sales_report" &&
    params.task &&
    typeof params.task === "object"
  ) {
    const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
    const periodDays =
      typeof args.periodDays === "number" && Number.isInteger(args.periodDays)
        ? Math.min(3650, Math.max(1, args.periodDays))
        : 365;
    const task = await startReportTask(env, tenant, periodDays);
    return jsonRpcResult(rpcId, { task });
  }

  if (method === "tasks/get") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    if (!taskId) {
      return jsonRpcError(rpcId, -32602, "taskId is required.");
    }
    const row = await getReportTaskRow(env, tenant, taskId);
    if (!row) {
      return jsonRpcError(
        rpcId,
        -32001,
        `Task "${taskId}" was not found for your account in this company.`
      );
    }
    return jsonRpcResult(rpcId, toMcpTask(row));
  }

  if (method === "tasks/result") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    if (!taskId) {
      return jsonRpcError(rpcId, -32602, "taskId is required.");
    }
    const row = await getReportTaskRow(env, tenant, taskId);
    if (!row) {
      return jsonRpcError(
        rpcId,
        -32001,
        `Task "${taskId}" was not found for your account in this company.`
      );
    }
    if (row.status === "input_required") {
      return jsonRpcResult(rpcId, {
        status: "input_required",
        elicitation: {
          message: `This report spans ${row.period_days} days (> 365 days). Confirm you want to run the full multi-year scan.`,
          requestedSchema: {
            type: "object",
            properties: {
              confirm: {
                type: "boolean",
                title: "Confirm multi-year report",
              },
            },
            required: ["confirm"],
          },
        },
      });
    }
    return jsonRpcResult(rpcId, {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              taskId: row.report_id,
              status: mapReportStatusToMcpTaskStatus(row.status),
              dbStatus: row.status,
              currentStep: row.current_step,
              progressPct: row.progress_pct,
              totalOrders: row.total_orders,
              totalRevenueUsd: Number(row.total_revenue_usd),
              summary: row.summary_json,
              refusalReason: row.refusal_reason,
            },
            null,
            2
          ),
        },
      ],
    });
  }

  if (method === "tasks/cancel") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    if (!taskId) {
      return jsonRpcError(rpcId, -32602, "taskId is required.");
    }
    const cancelled = await cancelReportTask(env, tenant, taskId);
    if (!cancelled) {
      return jsonRpcError(
        rpcId,
        -32001,
        `Task "${taskId}" was not found for your account in this company.`
      );
    }
    return jsonRpcResult(rpcId, cancelled);
  }

  if (method === "tasks/update") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    if (!taskId) {
      return jsonRpcError(rpcId, -32602, "taskId is required.");
    }
    const input = (params.input as Record<string, unknown> | undefined) ?? {};
    const updated = await updateReportTask(env, tenant, taskId, {
      confirm: Boolean(input.confirm),
    });
    if (!updated) {
      return jsonRpcError(
        rpcId,
        -32001,
        `Task "${taskId}" was not found for your account in this company.`
      );
    }
    return jsonRpcResult(rpcId, updated);
  }

  if (method === "tasks/list") {
    const tasks = await listReportTasks(env, tenant);
    return jsonRpcResult(rpcId, { tasks });
  }

  return null;
}

export { SalesReportWorkflow };
