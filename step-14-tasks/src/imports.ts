import type { Client } from "pg";
import { ensureCompanySeeded, withTenantTransaction } from "./db";
import {
  resolveTenantConnection,
  resolveTenantContext,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

export const MAX_IMPORT_CSV_BYTES = 100 * 1024;
export const MAX_IMPORT_ROWS = 1000;
export const IMPORT_BATCH_SIZE = 50;
const ALLOWED_IMPORT_ROLES = new Set(["owner", "admin", "member"]);
const ALLOWED_STATUSES = new Set(["pending", "completed", "cancelled"]);

export interface OrderImportRowPayload {
  rowNumber: number;
  customerId: string;
  productId: string;
  quantityRaw: string;
  statusRaw: string;
  rawRow: string;
}

export interface OrderImportBatchMessage {
  importId: string;
  tenant: TenantEnvelope;
  rows: OrderImportRowPayload[];
}

export interface ImportEnv {
  DB: D1Database;
  SETTINGS?: KVNamespace;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
  AI?: Ai;
}

export function canImportOrders(role: string): boolean {
  return ALLOWED_IMPORT_ROLES.has(role);
}

export function parseOrderImportCsv(csvText: string): OrderImportRowPayload[] {
  const byteLength = new TextEncoder().encode(csvText).byteLength;
  if (byteLength > MAX_IMPORT_CSV_BYTES) {
    throw new Error(
      `CSV payload exceeds the ${MAX_IMPORT_CSV_BYTES} byte limit (${byteLength} bytes). Split the file or wait for direct file upload support.`
    );
  }

  const lines = csvText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    throw new Error(
      "CSV must include a header row (customer_id,product_id,quantity[,status]) and at least one data row."
    );
  }

  const headers = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const customerIdx = headers.indexOf("customer_id");
  const productIdx = headers.indexOf("product_id");
  const quantityIdx = headers.indexOf("quantity");
  const statusIdx = headers.indexOf("status");

  if (customerIdx === -1 || productIdx === -1 || quantityIdx === -1) {
    throw new Error(
      "Invalid CSV header. Required columns: customer_id, product_id, quantity (optional: status)."
    );
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_IMPORT_ROWS) {
    throw new Error(
      `CSV has ${dataLines.length} rows, exceeding the ${MAX_IMPORT_ROWS}-row limit per import.`
    );
  }

  return dataLines.map((line, index) => {
    const cols = line.split(",").map((c) => c.trim());
    return {
      rowNumber: index + 1,
      customerId: cols[customerIdx] ?? "",
      productId: cols[productIdx] ?? "",
      quantityRaw: cols[quantityIdx] ?? "",
      statusRaw: statusIdx !== -1 ? (cols[statusIdx] ?? "") : "pending",
      rawRow: line.slice(0, 500),
    };
  });
}

export function chunkImportRows<T>(items: T[], size = IMPORT_BATCH_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function recordRowFailure(
  client: Client,
  orgId: string,
  importId: string,
  row: OrderImportRowPayload,
  reason: string
): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO import_failures (org_id, import_id, row_number, reason, raw_row)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [orgId, importId, row.rowNumber, reason, row.rawRow]
  );
  return (res.rowCount ?? 0) > 0;
}

async function markImportRefused(
  env: ImportEnv,
  tenant: TenantEnvelope,
  importId: string,
  reason: string
): Promise<void> {
  const fallbackCtx: TenantContext = {
    orgId: tenant.orgId,
    userId: tenant.userId,
    role: "member",
    tier: "shared",
    requestId: tenant.requestId,
  };
  const connStr = resolveTenantConnection(env, fallbackCtx);
  await withTenantTransaction(connStr, tenant.orgId, async (client) => {
    await client.query(
      `UPDATE imports
       SET status = 'refused',
           refusal_reason = COALESCE(refusal_reason, $3),
           updated_at = NOW()
       WHERE org_id = $1 AND import_id = $2`,
      [tenant.orgId, importId, reason]
    );
  });
}

export async function processOrderImportMessage(
  env: ImportEnv,
  message: OrderImportBatchMessage
): Promise<{ doneAdded: number; failedAdded: number; refused: boolean }> {
  const { importId, tenant, rows } = message;

  // Re-verify caller's current organization membership & role at execution time.
  const liveTenant = await resolveTenantContext(env, tenant.userId, tenant.orgId);
  if (!liveTenant || !canImportOrders(liveTenant.role)) {
    await markImportRefused(
      env,
      tenant,
      importId,
      "User membership or import permission was revoked before batch execution."
    );
    return { doneAdded: 0, failedAdded: 0, refused: true };
  }

  const connStr = resolveTenantConnection(env, liveTenant);
  return withTenantTransaction(connStr, liveTenant.orgId, async (client) => {
    const imp = await client.query<{ status: string }>(
      "SELECT status FROM imports WHERE org_id = $1 AND import_id = $2",
      [liveTenant.orgId, importId]
    );
    if (imp.rowCount === 0) {
      return { doneAdded: 0, failedAdded: 0, refused: false };
    }
    if (imp.rows[0].status === "refused") {
      return { doneAdded: 0, failedAdded: 0, refused: true };
    }

    await ensureCompanySeeded(client, liveTenant.orgId, env.AI);

    let doneAdded = 0;
    let failedAdded = 0;
    const orderDate = new Date().toISOString().slice(0, 10);

    for (const row of rows) {
      if (!row.customerId) {
        if (await recordRowFailure(client, liveTenant.orgId, importId, row, "Missing customer_id.")) {
          failedAdded++;
        }
        continue;
      }
      if (!row.productId) {
        if (await recordRowFailure(client, liveTenant.orgId, importId, row, "Missing product_id.")) {
          failedAdded++;
        }
        continue;
      }

      const qty = Number(row.quantityRaw);
      if (!Number.isInteger(qty) || qty < 1 || qty > 10000) {
        if (
          await recordRowFailure(
            client,
            liveTenant.orgId,
            importId,
            row,
            `Invalid quantity "${row.quantityRaw}" (must be an integer 1..10000).`
          )
        ) {
          failedAdded++;
        }
        continue;
      }

      const status = (row.statusRaw || "pending").toLowerCase();
      if (!ALLOWED_STATUSES.has(status)) {
        if (
          await recordRowFailure(
            client,
            liveTenant.orgId,
            importId,
            row,
            `Invalid status "${row.statusRaw}" (expected pending, completed, or cancelled).`
          )
        ) {
          failedAdded++;
        }
        continue;
      }

      const cust = await client.query<{ customer_id: string }>(
        "SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = $2",
        [liveTenant.orgId, row.customerId]
      );
      if (cust.rowCount === 0) {
        if (
          await recordRowFailure(
            client,
            liveTenant.orgId,
            importId,
            row,
            `Customer "${row.customerId}" not found in this organization.`
          )
        ) {
          failedAdded++;
        }
        continue;
      }

      const prod = await client.query<{
        product_id: string;
        current_price_cents: number;
      }>(
        "SELECT product_id, current_price_cents FROM products WHERE org_id = $1 AND product_id = $2",
        [liveTenant.orgId, row.productId]
      );
      if (prod.rowCount === 0) {
        if (
          await recordRowFailure(
            client,
            liveTenant.orgId,
            importId,
            row,
            `Product "${row.productId}" not found in this organization.`
          )
        ) {
          failedAdded++;
        }
        continue;
      }

      const importKey = `${importId}:row:${row.rowNumber}`;
      const orderId = `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

      const insertedOrder = await client.query<{ order_id: string }>(
        `INSERT INTO orders (org_id, order_id, customer_id, order_date, status, import_key)
         VALUES ($1, $2, $3, $4::date, $5, $6)
         ON CONFLICT (org_id, import_key) WHERE import_key IS NOT NULL DO NOTHING
         RETURNING order_id`,
        [liveTenant.orgId, orderId, row.customerId, orderDate, status, importKey]
      );

      if ((insertedOrder.rowCount ?? 0) > 0) {
        await client.query(
          `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
           VALUES ($1, $2, 1, $3, $4, $5)`,
          [
            liveTenant.orgId,
            insertedOrder.rows[0].order_id,
            row.productId,
            qty,
            prod.rows[0].current_price_cents,
          ]
        );
        doneAdded++;
      }
    }

    await client.query(
      `UPDATE imports
       SET done_rows = done_rows + $3,
           failed_rows = failed_rows + $4,
           status = CASE
             WHEN status = 'refused' THEN 'refused'
             WHEN (done_rows + $3 + failed_rows + $4) >= total_rows THEN
               CASE WHEN (failed_rows + $4) > 0 THEN 'completed_with_errors' ELSE 'completed' END
             ELSE 'processing'
           END,
           updated_at = NOW()
       WHERE org_id = $1 AND import_id = $2`,
      [liveTenant.orgId, importId, doneAdded, failedAdded]
    );

    return { doneAdded, failedAdded, refused: false };
  });
}

export async function processOrderImportDlqMessage(
  env: ImportEnv,
  message: OrderImportBatchMessage
): Promise<number> {
  const { importId, tenant, rows } = message;
  const fallbackCtx: TenantContext = {
    orgId: tenant.orgId,
    userId: tenant.userId,
    role: "member",
    tier: "shared",
    requestId: tenant.requestId,
  };
  const connStr = resolveTenantConnection(env, fallbackCtx);

  return withTenantTransaction(connStr, tenant.orgId, async (client) => {
    let failedAdded = 0;
    for (const row of rows) {
      if (
        await recordRowFailure(
          client,
          tenant.orgId,
          importId,
          row,
          "Batch exhausted queue retries in dead-letter queue."
        )
      ) {
        failedAdded++;
      }
    }

    await client.query(
      `UPDATE imports
       SET failed_rows = failed_rows + $3,
           status = CASE
             WHEN status = 'refused' THEN 'refused'
             WHEN (done_rows + failed_rows + $3) >= total_rows THEN
               CASE WHEN (failed_rows + $3) > 0 THEN 'completed_with_errors' ELSE 'completed' END
             ELSE 'processing'
           END,
           updated_at = NOW()
       WHERE org_id = $1 AND import_id = $2`,
      [tenant.orgId, importId, failedAdded]
    );

    return failedAdded;
  });
}

export async function processOrderImportBatch(
  batch: MessageBatch<OrderImportBatchMessage>,
  env: ImportEnv
): Promise<void> {
  const isDlq = batch.queue.endsWith("-dlq");
  for (const msg of batch.messages) {
    try {
      if (isDlq) {
        await processOrderImportDlqMessage(env, msg.body);
      } else {
        await processOrderImportMessage(env, msg.body);
      }
      msg.ack();
    } catch (err) {
      console.error(
        `Queue ${batch.queue} message ${msg.id} failed:`,
        err instanceof Error ? err.message : String(err)
      );
      msg.retry();
    }
  }
}
