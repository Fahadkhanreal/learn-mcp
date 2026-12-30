const baseUrl = (
  process.argv[2] ||
  process.env.SMOKE_BASE_URL ||
  "https://learn-mcp-step-18.fahadkhanreal.workers.dev"
).replace(/\/+$/, "");

async function main() {
  console.log(`Running smoke test against ${baseUrl}...`);

  const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
  if (prmRes.status !== 200) {
    throw new Error(`Protected resource metadata returned ${prmRes.status}`);
  }
  const prm = (await prmRes.json()) as { resource?: string };
  if (prm.resource !== `${baseUrl}/mcp`) {
    throw new Error(`Unexpected resource URL in metadata: ${prm.resource}`);
  }

  const oasRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
  if (oasRes.status !== 200) {
    throw new Error(`OAuth authorization server metadata returned ${oasRes.status}`);
  }

  const mcpRes = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  if (mcpRes.status !== 401) {
    throw new Error(`Expected 401 on unauthenticated /mcp, got ${mcpRes.status}`);
  }
  const wwwAuth = mcpRes.headers.get("www-authenticate") ?? "";
  if (!wwwAuth.includes("resource_metadata=")) {
    throw new Error(`Missing resource_metadata in WWW-Authenticate: ${wwwAuth}`);
  }

  console.log("Smoke test PASSED: discovery metadata (200) and /mcp auth challenge (401) verified.");
}

main().catch((err) => {
  console.error("Smoke test FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
