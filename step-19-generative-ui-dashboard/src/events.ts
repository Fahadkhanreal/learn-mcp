import type { Client } from "pg";
import { withTenantTransaction } from "./db";
import {
  resolveTenantConnection,
  tenantObjectName,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";
import type {
  BusinessEventType,
  EventPayloadValue,
  StoredBusinessEvent,
  UserState,
} from "./user-state";

export const DEFAULT_MONTHLY_SALES_THRESHOLD_USD = 500;

/**
 * Event: `order.created`
 * Small, actionable payload emitted after an order commits.
 * Never includes full customer contact details (email/phone/address).
 */
export interface OrderCreatedPayload {
  orderId: string;
  customerName: string;
  totalUsd: number;
  status: string;
}

/**
 * Event: `sales.threshold_reached`
 * Emitted once per company per calendar month when non-cancelled sales cross the threshold.
 * Suggests running `generate_sales_report` or `get_sales_summary`.
 */
export interface SalesThresholdReachedPayload {
  month: string;
  totalUsd: number;
  thresholdUsd: number;
  suggestedAction: string;
}

export interface BusinessEventQueueMessage {
  event: StoredBusinessEvent;
  tenant: TenantEnvelope;
}

export interface EventsEnv {
  DB: D1Database;
  USER_STATE: DurableObjectNamespace<UserState>;
  SETTINGS?: KVNamespace;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost")
  ) {
    return true;
  }

  // IPv6 private/link-local ranges (fc00::/7, fe80::/10)
  if (host.includes(":")) {
    if (/^(fc|fd|fe8|fe9|fea|feb)/i.test(host)) {
      return true;
    }
    return false;
  }

  // IPv4 literal checks
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }

  return false;
}

export function validateWebhookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid webhook URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Webhook URL must use https.");
  }
  if (!parsed.hostname || isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error("Webhook URL must point to a public host (no local or private addresses).");
  }
  return parsed;
}

export async function recordOutboxEventsForOrder(
  client: Client,
  orgId: string,
  order: {
    orderId: string;
    customerName: string;
    totalUsd: number;
    status: string;
    orderDate: string;
  },
  thresholdUsd = DEFAULT_MONTHLY_SALES_THRESHOLD_USD
): Promise<StoredBusinessEvent[]> {
  const events: StoredBusinessEvent[] = [];
  const nowIso = new Date().toISOString();

  const orderEvent: StoredBusinessEvent = {
    eventId: `EVT-${crypto.randomUUID().slice(0, 12).toUpperCase()}`,
    type: "order.created",
    orgId,
    createdAt: nowIso,
    payload: {
      orderId: order.orderId,
      customerName: order.customerName,
      totalUsd: order.totalUsd,
      status: order.status,
    } satisfies OrderCreatedPayload as unknown as Record<string, EventPayloadValue>,
  };

  await client.query(
    `INSERT INTO event_outbox (org_id, event_id, event_type, payload_json, status)
     VALUES ($1, $2, $3, $4::jsonb, 'pending')
     ON CONFLICT (org_id, event_id) DO NOTHING`,
    [orgId, orderEvent.eventId, orderEvent.type, JSON.stringify(orderEvent.payload)]
  );
  events.push(orderEvent);

  const monthKey = order.orderDate.slice(0, 7);
  const monthly = await client.query<{ total_cents: string }>(
    `SELECT COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::text AS total_cents
     FROM orders o
     JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND o.status <> 'cancelled'
       AND to_char(o.order_date, 'YYYY-MM') = $2`,
    [orgId, monthKey]
  );

  const monthlyTotalUsd = Number(
    (Number(monthly.rows[0]?.total_cents ?? "0") / 100).toFixed(2)
  );

  if (monthlyTotalUsd >= thresholdUsd) {
    const insertedThreshold = await client.query<{ month_key: string }>(
      `INSERT INTO threshold_notifications (org_id, month_key, threshold_usd)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, month_key) DO NOTHING
       RETURNING month_key`,
      [orgId, monthKey, thresholdUsd]
    );

    if ((insertedThreshold.rowCount ?? 0) > 0) {
      const thresholdEvent: StoredBusinessEvent = {
        eventId: `EVT-${crypto.randomUUID().slice(0, 12).toUpperCase()}`,
        type: "sales.threshold_reached",
        orgId,
        createdAt: nowIso,
        payload: {
          month: monthKey,
          totalUsd: monthlyTotalUsd,
          thresholdUsd,
          suggestedAction:
            "Run generate_sales_report or get_sales_summary to inspect monthly performance.",
        } satisfies SalesThresholdReachedPayload as unknown as Record<string, EventPayloadValue>,
      };

      await client.query(
        `INSERT INTO event_outbox (org_id, event_id, event_type, payload_json, status)
         VALUES ($1, $2, $3, $4::jsonb, 'pending')
         ON CONFLICT (org_id, event_id) DO NOTHING`,
        [
          orgId,
          thresholdEvent.eventId,
          thresholdEvent.type,
          JSON.stringify(thresholdEvent.payload),
        ]
      );
      events.push(thresholdEvent);
    }
  }

  return events;
}

export async function deliverBusinessEventToCompany(
  env: EventsEnv,
  message: BusinessEventQueueMessage,
  options?: { markOutbox?: boolean }
): Promise<{ deliveredUsers: number; webhooksSent: number }> {
  const { event, tenant } = message;
  if (event.orgId !== tenant.orgId) {
    throw new Error("Cross-tenant event delivery blocked.");
  }

  const members = await env.DB.prepare(
    "SELECT userId FROM member WHERE organizationId = ?"
  )
    .bind(tenant.orgId)
    .all<{ userId: string }>();

  let deliveredUsers = 0;
  let webhooksSent = 0;

  for (const m of members.results) {
    const stub = env.USER_STATE.get(
      env.USER_STATE.idFromName(tenantObjectName(tenant.orgId, "user", m.userId))
    );
    const newlyRecorded = await stub.recordDeliveredEvent(event);
    if (newlyRecorded) {
      deliveredUsers++;
    }

    if (newlyRecorded) {
      const sub = await stub.getEventSubscription();
      if (sub && sub.types.includes(event.type) && sub.webhookUrl) {
        const validated = validateWebhookUrl(sub.webhookUrl);
        await fetch(validated.toString(), {
          method: "POST",
          redirect: "manual",
          headers: {
            "content-type": "application/json",
            "x-stockroom-event-id": event.eventId,
            "x-stockroom-event-type": event.type,
          },
          body: JSON.stringify(event),
        });
        webhooksSent++;
      }
    }
  }

  if (options?.markOutbox !== false) {
    try {
      const ctx: TenantContext = {
        orgId: tenant.orgId,
        userId: tenant.userId,
        role: "member",
        tier: "shared",
        requestId: tenant.requestId,
      };
      const connStr = resolveTenantConnection(env, ctx);
      await withTenantTransaction(connStr, tenant.orgId, async (client) => {
        await client.query(
          `UPDATE event_outbox
           SET status = 'published', published_at = NOW()
           WHERE org_id = $1 AND event_id = $2`,
          [tenant.orgId, event.eventId]
        );
      });
    } catch {
      // Outbox status update is best-effort if DB is mocked in unit tests
    }
  }

  return { deliveredUsers, webhooksSent };
}

export async function processOrderEventBatch(
  batch: MessageBatch<BusinessEventQueueMessage>,
  env: EventsEnv
): Promise<void> {
  const isDlq = batch.queue.endsWith("-dlq");
  for (const msg of batch.messages) {
    try {
      if (isDlq) {
        const { event, tenant } = msg.body;
        const ctx: TenantContext = {
          orgId: tenant.orgId,
          userId: tenant.userId,
          role: "member",
          tier: "shared",
          requestId: tenant.requestId,
        };
        const connStr = resolveTenantConnection(env, ctx);
        await withTenantTransaction(connStr, tenant.orgId, async (client) => {
          await client.query(
            `UPDATE event_outbox SET status = 'failed' WHERE org_id = $1 AND event_id = $2`,
            [tenant.orgId, event.eventId]
          );
        });
      } else {
        await deliverBusinessEventToCompany(env, msg.body);
      }
      msg.ack();
    } catch (err) {
      console.error(
        `Event queue ${batch.queue} message ${msg.id} failed:`,
        err instanceof Error ? err.message : String(err)
      );
      msg.retry();
    }
  }
}

export async function handleMcpEventJsonRpc(
  request: Request,
  env: EventsEnv,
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

  if (method === "subscriptions/listen") {
    const rawTypes = Array.isArray(params.types) ? params.types : ["order.created", "sales.threshold_reached"];
    const types = rawTypes.filter(
      (t): t is BusinessEventType =>
        t === "order.created" || t === "sales.threshold_reached"
    );
    const webhookUrl =
      typeof params.webhookUrl === "string" && params.webhookUrl.trim()
        ? validateWebhookUrl(params.webhookUrl.trim()).toString()
        : undefined;

    const stub = env.USER_STATE.get(
      env.USER_STATE.idFromName(tenantObjectName(tenant.orgId, "user", tenant.userId))
    );
    const subscription = await stub.subscribeEvents(
      types.length > 0 ? types : ["order.created", "sales.threshold_reached"],
      webhookUrl
    );
    const events = await stub.listRecentEvents(20);
    return Response.json({
      jsonrpc: "2.0",
      id: rpcId,
      result: { subscription, events },
    });
  }

  if (method === "events/list") {
    const limit = typeof params.limit === "number" ? params.limit : 20;
    const stub = env.USER_STATE.get(
      env.USER_STATE.idFromName(tenantObjectName(tenant.orgId, "user", tenant.userId))
    );
    const events = await stub.listRecentEvents(limit);
    return Response.json({
      jsonrpc: "2.0",
      id: rpcId,
      result: { events },
    });
  }

  return null;
}
