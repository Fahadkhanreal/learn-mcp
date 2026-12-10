import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Deliberately poorly designed example for Step 02 comparison (not wired into the Worker).
const memoryNotes = new Map<string, string>();

export function registerBadTools(server: McpServer): void {
  server.registerTool(
    "do_thing",
    {
      // Problem 1: Vague name and missing description.
      // Problem 2: Loose schema with no enums, length limits, or field descriptions.
      inputSchema: z.object({
        mode: z.string(),
        key: z.string().optional(),
        val: z.string().optional(),
      }),
      // Problem 3: Missing outputSchema and missing safety annotations (readOnlyHint / destructiveHint).
    },
    async ({ mode, key, val }) => {
      // Problem 4: In-memory Map loses data across Worker isolates.
      if (mode === "add") {
        const id = String(Date.now());
        memoryNotes.set(id, val ?? "");
        return { content: [{ type: "text", text: id }] };
      }

      if (mode === "get") {
        const found = key ? memoryNotes.get(key) : undefined;
        if (!found) {
          // Problem 5: Opaque error code without telling the model how to recover.
          return { content: [{ type: "text", text: '{"error":"ERR_404"}' }] };
        }
        return { content: [{ type: "text", text: found }] };
      }

      if (mode === "del" && key) {
        memoryNotes.delete(key);
        return { content: [{ type: "text", text: "ok" }] };
      }

      return { content: [{ type: "text", text: "bad mode" }] };
    }
  );
}
