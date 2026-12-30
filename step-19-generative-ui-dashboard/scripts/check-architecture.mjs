import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const srcDir = path.join(rootDir, "src");

function listTsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

const violations = [];
for (const file of listTsFiles(srcDir)) {
  const rel = path.relative(rootDir, file).replace(/\\/g, "/");
  const content = fs.readFileSync(file, "utf8");

  // Boundary 1: Only src/db.ts may import runtime pg or instantiate new Client()
  if (rel !== "src/db.ts") {
    const nonTypePgImport = /^import\s+(?!type\b).*from\s+["']pg["']/m;
    if (nonTypePgImport.test(content)) {
      violations.push(`${rel}: runtime import from "pg" is only allowed in src/db.ts (use withTenantTransaction).`);
    }
    if (/\bnew\s+Client\s*\(/.test(content)) {
      violations.push(`${rel}: direct "new Client(" is only allowed in src/db.ts.`);
    }
  }

  // Boundary 2: No eval or new Function
  if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(content)) {
    violations.push(`${rel}: dynamic code execution (eval/new Function) is forbidden.`);
  }

  // Boundary 3: No embedded Neon/API secrets
  if (/\bnpg_[A-Za-z0-9]{8,}|\bsk-[A-Za-z0-9_-]{12,}/.test(content)) {
    violations.push(`${rel}: potential hardcoded secret detected.`);
  }
}

if (violations.length > 0) {
  console.error("ARCHITECTURE CHECK FAILED:");
  for (const v of violations) {
    console.error(` - ${v}`);
  }
  process.exit(1);
}

console.log(`Architecture check passed (${listTsFiles(srcDir).length} source files verified).`);
