import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { ensureCompanySeeded, withTenantTransaction } from "./db";
import {
  resolveTenantConnection,
  resolveTenantContext,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

export interface SalesReportParams {
  reportId: string;
  periodDays: number;
  tenant: TenantEnvelope;
}

export interface ApprovalEventPayload {
  approvedByUserId: string;
  approved: boolean;
  note?: string;
}

export interface LargeReportConfirmPayload {
  confirmedByUserId: string;
  confirmedByOrgId: string;
  confirm: boolean;
}

export interface WorkflowEnv {
  DB: D1Database;
  SETTINGS?: KVNamespace;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
  AI?: Ai;
}

export interface SalesSummary {
  totalOrders: number;
  totalRevenueUsd: number;
  byMonth: Array<{ month: string; revenueUsd: number; orderCount: number }>;
  topProducts: Array<{ productId: string; name: string; revenueUsd: number; units: number }>;
  topCustomers: Array<{ customerId: string; name: string; revenueUsd: number; orderCount: number }>;
}

export function isApproverRole(role: string): boolean {
  return role === "owner" || role === "admin";
}

export async function checkPublishAuthority(
  env: Pick<WorkflowEnv, "DB">,
  orgId: string,
  starterUserId: string,
  approverUserId: string
): Promise<{ authorized: boolean; reason?: string }> {
  const starter = await resolveTenantContext(env, starterUserId, orgId);
  if (!starter) {
    return {
      authorized: false,
      reason: "Report starter is no longer a member of this organization.",
    };
  }

  const approver = await resolveTenantContext(env, approverUserId, orgId);
  if (!approver || !isApproverRole(approver.role)) {
    return {
      authorized: false,
      reason: "Approver is no longer an admin or owner of this organization.",
    };
  }

  return { authorized: true };
}

async function resolveConnectionForEnvelope(
  env: WorkflowEnv,
  tenant: TenantEnvelope
): Promise<{ connStr: string; ctx: TenantContext }> {
  const live = await resolveTenantContext(env, tenant.userId, tenant.orgId);
  const ctx: TenantContext = live ?? {
    orgId: tenant.orgId,
    userId: tenant.userId,
    role: "member",
    tier: "shared",
    requestId: tenant.requestId,
  };
  return { connStr: resolveTenantConnection(env, ctx), ctx };
}

export class SalesReportWorkflow extends WorkflowEntrypoint<
  WorkflowEnv,
  SalesReportParams
> {
  async run(
    event: WorkflowEvent<SalesReportParams>,
    step: WorkflowStep
  ): Promise<{ status: string; reportId: string; reason?: string }> {
    const { reportId, periodDays, tenant } = event.payload;

    const starterCheck = await step.do("init-report-record", async () => {
      const liveStarter = await resolveTenantContext(
        this.env,
        tenant.userId,
        tenant.orgId
      );
      if (!liveStarter) {
        return { ok: false as const, reason: "Starter is not a member of this organization." };
      }

      const connStr = resolveTenantConnection(this.env, liveStarter);
      await withTenantTransaction(connStr, tenant.orgId, async (client) => {
        await client.query(
          `INSERT INTO sales_reports (
             org_id, report_id, created_by_user_id, period_days, current_step, status, progress_pct, status_message
           )
           VALUES ($1, $2, $3, $4, 'init-report-record', 'running', 15, 'Initialized sales report job.')
           ON CONFLICT (org_id, report_id) DO UPDATE
           SET current_step = 'init-report-record',
               progress_pct = GREATEST(sales_reports.progress_pct, 15),
               status_message = 'Initialized sales report job.',
               updated_at = NOW()`,
          [tenant.orgId, reportId, tenant.userId, periodDays]
        );
      });
      return { ok: true as const };
    });

    if (!starterCheck.ok) {
      return { status: "refused", reportId, reason: starterCheck.reason };
    }

    if (periodDays > 365) {
      await step.do("mark-input-required", async () => {
        const { connStr } = await resolveConnectionForEnvelope(this.env, tenant);
        await withTenantTransaction(connStr, tenant.orgId, async (client) => {
          await client.query(
            `UPDATE sales_reports
             SET status = 'input_required',
                 current_step = 'awaiting_large_report_confirmation',
                 progress_pct = 20,
                 status_message = $3,
                 updated_at = NOW()
             WHERE org_id = $1 AND report_id = $2`,
            [
              tenant.orgId,
              reportId,
              `Report covers ${periodDays} days (> 365). User confirmation required via tasks/update.`,
            ]
          );
        });
      });

      let confirmPayload: LargeReportConfirmPayload | null = null;
      try {
        const confirmEvent = await step.waitForEvent<LargeReportConfirmPayload>(
          "wait-for-large-report-confirm",
          {
            type: "large-report-confirm",
            timeout: "1 hour",
          }
        );
        confirmPayload = confirmEvent.payload;
      } catch {
        await step.do("mark-large-report-timed-out", async () => {
          const { connStr } = await resolveConnectionForEnvelope(this.env, tenant);
          await withTenantTransaction(connStr, tenant.orgId, async (client) => {
            await client.query(
              `UPDATE sales_reports
               SET status = 'cancelled',
                   current_step = 'cancelled',
                   status_message = 'Large report confirmation timed out.',
                   refusal_reason = 'Large report confirmation timed out.',
                   updated_at = NOW()
               WHERE org_id = $1 AND report_id = $2`,
              [tenant.orgId, reportId]
            );
          });
        });
        return { status: "cancelled", reportId, reason: "Large report confirmation timed out." };
      }

      const confirmCheck = await step.do("verify-large-report-confirmation", async () => {
        if (
          !confirmPayload?.confirm ||
          confirmPayload.confirmedByOrgId !== tenant.orgId ||
          confirmPayload.confirmedByUserId !== tenant.userId
        ) {
          return {
            ok: false as const,
            reason: "Large report was declined or answered by a different user/company.",
          };
        }
        const liveMember = await resolveTenantContext(this.env, tenant.userId, tenant.orgId);
        if (!liveMember) {
          return {
            ok: false as const,
            reason: "User membership was revoked while task awaited confirmation.",
          };
        }
        const connStr = resolveTenantConnection(this.env, liveMember);
        await withTenantTransaction(connStr, tenant.orgId, async (client) => {
          await client.query(
            `UPDATE sales_reports
             SET status = 'running',
                 current_step = 'reading_sales_data',
                 progress_pct = 30,
                 status_message = 'Confirmation received. Reading sales data.',
                 updated_at = NOW()
             WHERE org_id = $1 AND report_id = $2`,
            [tenant.orgId, reportId]
          );
        });
        return { ok: true as const };
      });

      if (!confirmCheck.ok) {
        await step.do("cancel-unconfirmed-report", async () => {
          const { connStr } = await resolveConnectionForEnvelope(this.env, tenant);
          await withTenantTransaction(connStr, tenant.orgId, async (client) => {
            await client.query(
              `UPDATE sales_reports
               SET status = 'cancelled',
                   current_step = 'cancelled',
                   status_message = $3,
                   refusal_reason = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND report_id = $2`,
              [tenant.orgId, reportId, confirmCheck.reason]
            );
          });
        });
        return { status: "cancelled", reportId, reason: confirmCheck.reason };
      }
    }

    const summary = await step.do("read-and-summarize-sales", async (): Promise<SalesSummary> => {
      const { connStr } = await resolveConnectionForEnvelope(this.env, tenant);
      return withTenantTransaction(connStr, tenant.orgId, async (client) => {
        await ensureCompanySeeded(client, tenant.orgId, this.env.AI);

        const pageSize = 100;
        let offset = 0;
        const orderTotals = new Map<string, { month: string; customerId: string; customerName: string; cents: number }>();
        const monthMap = new Map<string, { cents: number; orders: Set<string> }>();
        const productMap = new Map<string, { name: string; cents: number; units: number }>();
        const customerMap = new Map<string, { name: string; cents: number; orders: Set<string> }>();

        while (true) {
          const page = await client.query<{
            order_id: string;
            order_date: string;
            customer_id: string;
            customer_name: string;
            product_id: string;
            product_name: string;
            quantity: number;
            unit_price_cents: number;
          }>(
            `SELECT
               o.order_id,
               to_char(o.order_date, 'YYYY-MM') AS order_date,
               c.customer_id,
               c.name AS customer_name,
               p.product_id,
               p.name AS product_name,
               oi.quantity,
               oi.unit_price_cents
             FROM orders o
             JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
             JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
             WHERE o.org_id = $1
               AND o.status <> 'cancelled'
               AND o.order_date >= (CURRENT_DATE - ($2::int * INTERVAL '1 day'))
             ORDER BY o.order_date ASC, o.order_id ASC, oi.line_number ASC
             LIMIT $3 OFFSET $4`,
            [tenant.orgId, periodDays, pageSize, offset]
          );

          for (const row of page.rows) {
            const lineCents = row.quantity * row.unit_price_cents;

            const ord = orderTotals.get(row.order_id) ?? {
              month: row.order_date,
              customerId: row.customer_id,
              customerName: row.customer_name,
              cents: 0,
            };
            ord.cents += lineCents;
            orderTotals.set(row.order_id, ord);

            const m = monthMap.get(row.order_date) ?? { cents: 0, orders: new Set<string>() };
            m.cents += lineCents;
            m.orders.add(row.order_id);
            monthMap.set(row.order_date, m);

            const pr = productMap.get(row.product_id) ?? {
              name: row.product_name,
              cents: 0,
              units: 0,
            };
            pr.cents += lineCents;
            pr.units += row.quantity;
            productMap.set(row.product_id, pr);

            const cu = customerMap.get(row.customer_id) ?? {
              name: row.customer_name,
              cents: 0,
              orders: new Set<string>(),
            };
            cu.cents += lineCents;
            cu.orders.add(row.order_id);
            customerMap.set(row.customer_id, cu);
          }

          if (page.rows.length < pageSize) {
            break;
          }
          offset += pageSize;
        }

        let totalCents = 0;
        for (const o of orderTotals.values()) {
          totalCents += o.cents;
        }

        return {
          totalOrders: orderTotals.size,
          totalRevenueUsd: Number((totalCents / 100).toFixed(2)),
          byMonth: Array.from(monthMap.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([month, v]) => ({
              month,
              revenueUsd: Number((v.cents / 100).toFixed(2)),
              orderCount: v.orders.size,
            })),
          topProducts: Array.from(productMap.entries())
            .sort((a, b) => b[1].cents - a[1].cents)
            .slice(0, 10)
            .map(([productId, v]) => ({
              productId,
              name: v.name,
              revenueUsd: Number((v.cents / 100).toFixed(2)),
              units: v.units,
            })),
          topCustomers: Array.from(customerMap.entries())
            .sort((a, b) => b[1].cents - a[1].cents)
            .slice(0, 10)
            .map(([customerId, v]) => ({
              customerId,
              name: v.name,
              revenueUsd: Number((v.cents / 100).toFixed(2)),
              orderCount: v.orders.size,
            })),
        };
      });
    });

    await step.do("save-draft-report", async () => {
      const { connStr } = await resolveConnectionForEnvelope(this.env, tenant);
      await withTenantTransaction(connStr, tenant.orgId, async (client) => {
        await client.query(
          `UPDATE sales_reports
           SET total_orders = $3,
               total_revenue_usd = $4,
               summary_json = $5::jsonb,
               current_step = 'waiting_for_manager_approval',
               progress_pct = 80,
               status_message = 'Summary computed. Waiting for manager approval.',
               status = CASE WHEN status IN ('running', 'waiting_approval', 'input_required') THEN 'waiting_approval' ELSE status END,
               updated_at = NOW()
           WHERE org_id = $1 AND report_id = $2`,
          [
            tenant.orgId,
            reportId,
            summary.totalOrders,
            summary.totalRevenueUsd,
            JSON.stringify(summary),
          ]
        );
      });
    });

    let approvalPayload: ApprovalEventPayload | null = null;
    try {
      const approvalEvent = await step.waitForEvent<ApprovalEventPayload>(
        "wait-for-manager-approval",
        {
          type: "manager-approval",
          timeout: "24 hours",
        }
      );
      approvalPayload = approvalEvent.payload;
    } catch {
      await step.do("mark-report-timed-out", async () => {
        const { connStr } = await resolveConnectionForEnvelope(this.env, tenant);
        await withTenantTransaction(connStr, tenant.orgId, async (client) => {
          await client.query(
            `UPDATE sales_reports
             SET status = 'refused',
                 current_step = 'timed_out',
                 refusal_reason = COALESCE(refusal_reason, 'Manager approval timed out.'),
                 updated_at = NOW()
             WHERE org_id = $1 AND report_id = $2 AND status = 'waiting_approval'`,
            [tenant.orgId, reportId]
          );
        });
      });
      return { status: "refused", reportId, reason: "Manager approval timed out." };
    }

    return step.do("verify-authority-and-publish", async () => {
      const { connStr } = await resolveConnectionForEnvelope(this.env, tenant);

      if (!approvalPayload?.approved) {
        const reason = approvalPayload?.note || "Manager declined to publish the report.";
        await withTenantTransaction(connStr, tenant.orgId, async (client) => {
          await client.query(
            `UPDATE sales_reports
             SET status = 'refused',
                 current_step = 'refused',
                 refusal_reason = $3,
                 updated_at = NOW()
             WHERE org_id = $1 AND report_id = $2`,
            [tenant.orgId, reportId, reason]
          );
        });
        return { status: "refused", reportId, reason };
      }

      const authCheck = await checkPublishAuthority(
        this.env,
        tenant.orgId,
        tenant.userId,
        approvalPayload.approvedByUserId
      );
      if (!authCheck.authorized) {
        const reason = authCheck.reason ?? "Publish authority check failed.";
        await withTenantTransaction(connStr, tenant.orgId, async (client) => {
          await client.query(
            `UPDATE sales_reports
             SET status = 'refused',
                 current_step = 'refused',
                 refusal_reason = $3,
                 updated_at = NOW()
             WHERE org_id = $1 AND report_id = $2`,
            [tenant.orgId, reportId, reason]
          );
        });
        return { status: "refused", reportId, reason };
      }

      await withTenantTransaction(connStr, tenant.orgId, async (client) => {
        await client.query(
          `UPDATE sales_reports
           SET status = 'published',
               current_step = 'published',
               progress_pct = 100,
               status_message = 'Report published.',
               approved_by_user_id = $3,
               published_at = COALESCE(published_at, NOW()),
               updated_at = NOW()
           WHERE org_id = $1 AND report_id = $2`,
          [tenant.orgId, reportId, approvalPayload.approvedByUserId]
        );
      });

      return { status: "published", reportId };
    });
  }
}
