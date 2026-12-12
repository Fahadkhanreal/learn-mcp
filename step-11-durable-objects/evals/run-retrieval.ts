import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withTenantTransaction } from "../src/db.ts";
import {
  deterministicEmbed,
  formatVectorLiteral,
  POLICY_SIMILARITY_THRESHOLD,
} from "../src/embeddings.ts";

interface EvalCase {
  orgId: string;
  query: string;
  expectedDocument: string | null;
  expectedLine: number | null;
  abstain: boolean;
}

function loadAppUserUrl(): string {
  if (process.env.APP_USER_DATABASE_URL) {
    return process.env.APP_USER_DATABASE_URL;
  }
  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    for (const line of fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq !== -1 && trimmed.slice(0, eq).trim() === "APP_USER_DATABASE_URL") {
        const val = trimmed.slice(eq + 1).trim();
        if (val) return val;
      }
    }
  }
  throw new Error("APP_USER_DATABASE_URL is missing.");
}

async function runEval() {
  const conn = loadAppUserUrl();
  const cases = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "evals", "retrieval.json"), "utf8")
  ) as EvalCase[];

  let foundInTop3 = 0;
  let answerableCount = 0;
  let abstainCorrect = 0;
  let abstainTotal = 0;

  for (const item of cases) {
    const queryVec = formatVectorLiteral(deterministicEmbed(item.query));
    const matches = await withTenantTransaction(conn, item.orgId, async (client) => {
      const res = await client.query<{
        document_id: string;
        line_number: number;
        similarity: number;
      }>(
        `SELECT document_id,
                line_number,
                ROUND((1 - (embedding <=> $1::vector))::numeric, 4)::float8 AS similarity
         FROM policy_passages
         WHERE org_id = $2
         ORDER BY embedding <=> $1::vector ASC
         LIMIT 3`,
        [queryVec, item.orgId]
      );
      return res.rows;
    });

    const topSim = matches[0]?.similarity ?? 0;
    const didAbstain = topSim < POLICY_SIMILARITY_THRESHOLD;

    if (item.abstain) {
      abstainTotal++;
      if (didAbstain) abstainCorrect++;
    } else {
      answerableCount++;
      const hit = matches.some(
        (m) =>
          m.document_id === item.expectedDocument &&
          m.line_number === item.expectedLine
      );
      if (hit && !didAbstain) foundInTop3++;
    }
  }

  console.log(
    `Retrieval Eval: Found-in-top-3 = ${foundInTop3}/${answerableCount}, Abstention = ${abstainCorrect}/${abstainTotal}`
  );
  assert.equal(foundInTop3, answerableCount, "Expected 100% found-in-top-3");
  assert.equal(abstainCorrect, abstainTotal, "Expected 100% abstention accuracy");
}

runEval().catch((err) => {
  console.error("Retrieval eval failed:", err);
  process.exit(1);
});
