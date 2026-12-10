/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcToolCallResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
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

async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>
): Promise<JsonRpcToolCallResponse> {
  const res = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
      },
    }),
  });

  expect(res.status).toBe(200);
  return parseSseOrJson(await res.text());
}

describe("learn-mcp-step-02 notes tools", () => {
  it("creates, lists, gets, and deletes a note in Workers KV", async () => {
    const createRes = await callTool(1, "create_note", {
      title: "Karachi Foods Follow-up",
      content: "Called Ali at Karachi Foods; wants updated price list on Friday.",
      category: "pricing",
      customer: "Karachi Foods",
    });

    expect(createRes.error).toBeUndefined();
    expect(createRes.result?.isError).not.toBe(true);
    const createdNote = createRes.result?.structuredContent?.note as {
      id: string;
      title: string;
      category: string;
    };
    expect(createdNote.id).toBeTruthy();
    expect(createdNote.category).toBe("pricing");

    const listRes = await callTool(2, "list_notes", { category: "pricing" });
    const listedNotes = listRes.result?.structuredContent?.notes as Array<{
      id: string;
    }>;
    expect(listedNotes.some((n) => n.id === createdNote.id)).toBe(true);

    const getRes = await callTool(3, "get_note", { id: createdNote.id });
    const fetchedNote = getRes.result?.structuredContent?.note as {
      content: string;
    };
    expect(fetchedNote.content).toContain("Karachi Foods");

    const delRes = await callTool(4, "delete_note", { id: createdNote.id });
    expect(delRes.result?.structuredContent).toEqual({
      deleted: true,
      id: createdNote.id,
    });

    const missingRes = await callTool(5, "get_note", { id: createdNote.id });
    expect(missingRes.result?.isError).toBe(true);
    expect(missingRes.result?.content?.[0]?.text).toContain("list_notes");
  });
});
