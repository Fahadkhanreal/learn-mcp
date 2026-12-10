/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: {
    code: number;
    message: string;
  };
}

function parseSseOrJson(raw: string): JsonRpcResponse {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as JsonRpcResponse;
  }

  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter(Boolean);

  if (dataLines.length === 0) {
    throw new Error(`Unexpected response payload: ${raw}`);
  }

  return JSON.parse(dataLines[dataLines.length - 1]) as JsonRpcResponse;
}

async function rpc(
  id: number,
  method: string,
  params?: Record<string, unknown>
): Promise<JsonRpcResponse> {
  const res = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });

  expect(res.status).toBe(200);
  return parseSseOrJson(await res.text());
}

describe("learn-mcp-step-03 tools, resources, and prompts", () => {
  it("exposes created notes as resources and provides summarize_notes prompt", async () => {
    const createRes = await rpc(1, "tools/call", {
      name: "create_note",
      arguments: {
        title: "Lahore Mart Order",
        content: "Requested 50 cartons for next Monday delivery.",
        category: "order",
        customer: "Lahore Mart",
      },
    });
    expect(createRes.error).toBeUndefined();

    const structured = createRes.result?.structuredContent as {
      note: { id: string };
    };
    const noteId = structured.note.id;

    // 1. List resources and verify note://{id} appears
    const listResourcesRes = await rpc(2, "resources/list");
    expect(listResourcesRes.error).toBeUndefined();
    const resources = listResourcesRes.result?.resources as Array<{
      uri: string;
      name: string;
    }>;
    expect(resources.some((r) => r.uri === `note://${noteId}`)).toBe(true);

    // 2. Read the note resource
    const readRes = await rpc(3, "resources/read", {
      uri: `note://${noteId}`,
    });
    expect(readRes.error).toBeUndefined();
    const contents = readRes.result?.contents as Array<{
      uri: string;
      text: string;
    }>;
    expect(contents[0]?.text).toContain("Requested 50 cartons");

    // 3. List and get summarize_notes prompt
    const listPromptsRes = await rpc(4, "prompts/list");
    expect(listPromptsRes.error).toBeUndefined();
    const prompts = listPromptsRes.result?.prompts as Array<{ name: string }>;
    expect(prompts.some((p) => p.name === "summarize_notes")).toBe(true);

    const getPromptRes = await rpc(5, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "order" },
    });
    expect(getPromptRes.error).toBeUndefined();
    const messages = getPromptRes.result?.messages as Array<{
      role: string;
      content: { text: string };
    }>;
    expect(messages[0]?.content.text).toContain("order");
    expect(messages[0]?.content.text).toContain("list_notes");

    // 4. Clean up via delete_note
    const delRes = await rpc(6, "tools/call", {
      name: "delete_note",
      arguments: { id: noteId },
    });
    expect(delRes.error).toBeUndefined();
  });
});
