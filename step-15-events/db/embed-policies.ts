import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_POLICY_DOCS,
  ensureCompanySeeded,
  upsertPolicyDocument,
  withTenantTransaction,
} from "../src/db.ts";

function loadAppUserUrl(): string {
  if (process.env.APP_USER_DATABASE_URL) {
    return process.env.APP_USER_DATABASE_URL;
  }

  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      if (trimmed.slice(0, eq).trim() === "APP_USER_DATABASE_URL") {
        const val = trimmed.slice(eq + 1).trim();
        if (val) return val;
      }
    }
  }

  throw new Error("APP_USER_DATABASE_URL is missing in .dev.vars or env.");
}

async function main() {
  const conn = loadAppUserUrl();

  // Company Alpha: 10% introductory discount
  await withTenantTransaction(conn, "org-alpha", async (client) => {
    await ensureCompanySeeded(client, "org-alpha");
    for (const doc of DEFAULT_POLICY_DOCS) {
      await upsertPolicyDocument(
        client,
        "org-alpha",
        doc.documentId,
        doc.title,
        doc.lines
      );
    }
  });

  // Company Beta: 20% introductory discount (higher limit than Alpha)
  await withTenantTransaction(conn, "org-beta", async (client) => {
    await ensureCompanySeeded(client, "org-beta");
    await upsertPolicyDocument(
      client,
      "org-beta",
      "discounts.md",
      "Sales Discount Policy",
      [
        "New customers may receive up to a 20% introductory discount on their first order.",
        "Bulk orders over 50 units qualify for a 25% volume discount with manager approval.",
        "Seasonal promotional discounts cannot be combined with volume discounts.",
      ]
    );
  });

  console.log("Embedded policies and product descriptions for org-alpha and org-beta.");
}

main().catch((err) => {
  console.error("Embed failed:", err);
  process.exit(1);
});
