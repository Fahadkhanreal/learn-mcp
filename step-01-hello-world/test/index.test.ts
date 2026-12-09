/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcToolCallResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: {
    code: number;
    message: string;
  };
}

function parseSseOrJson(raw: string): JsonRpcToolCallResponse {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as JsonRpcToolCallResponse;
  }

  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter(Boolean);

  if (dataLines.length === 0) {
    throw new Error(`Unexpected response payload: ${raw}`);
  }

  return JSON.parse(dataLines[dataLines.length - 1]) as JsonRpcToolCallResponse;
}

describe("learn-mcp-step-01 stateless MCP server", () => {
  it("handles 20 concurrent greet requests without cross-request state leakage", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User-${i + 1}`);

    const responses = await Promise.all(
      names.map(async (name, index) => {
        const res = await SELF.fetch("https://example.com/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: index + 1,
            method: "tools/call",
            params: {
              name: "greet",
              arguments: { name },
            },
          }),
        });

        expect(res.status).toBe(200);
        const bodyText = await res.text();
        const payload = parseSseOrJson(bodyText);
        return { name, payload };
      })
    );

    for (const { name, payload } of responses) {
      expect(payload.error).toBeUndefined();
      const text = payload.result?.content?.[0]?.text ?? "";
      expect(text).toContain(name);
    }
  });
});
