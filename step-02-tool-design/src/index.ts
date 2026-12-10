import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

const NOTE_PREFIX = "note:";

const NoteCategorySchema = z.enum([
  "follow_up",
  "pricing",
  "order",
  "complaint",
  "general",
]);

const NoteSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  category: NoteCategorySchema,
  customer: z.string().nullable(),
  createdAt: z.string(),
});

const NoteSchema = NoteSummarySchema.extend({
  content: z.string(),
});

type NoteRecord = z.infer<typeof NoteSchema>;
type NoteSummary = z.infer<typeof NoteSummarySchema>;

function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

function toSummary(note: NoteRecord): NoteSummary {
  return {
    id: note.id,
    title: note.title,
    category: note.category,
    customer: note.customer,
    createdAt: note.createdAt,
  };
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List saved sales account notes as short summaries (id, title, category, customer, createdAt). Use this to find note IDs before calling get_note or delete_note.",
      inputSchema: z.object({
        category: NoteCategorySchema.optional().describe(
          "Optional category filter: follow_up, pricing, order, complaint, or general."
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of notes to return (1-50, default 20)."),
        cursor: z
          .string()
          .optional()
          .describe("Pagination cursor returned by a previous list_notes call."),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummarySchema),
        nextCursor: z.string().nullable(),
        totalReturned: z.number(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, limit, cursor }) => {
      const listed = await env.NOTES.list({
        prefix: NOTE_PREFIX,
        limit,
        cursor,
      });

      const rawNotes = await Promise.all(
        listed.keys.map((key) => env.NOTES.get<NoteRecord>(key.name, "json"))
      );

      const summaries = rawNotes
        .filter((n): n is NoteRecord => n !== null)
        .filter((n) => (category ? n.category === category : true))
        .map(toSummary);

      const nextCursor = listed.list_complete ? null : (listed.cursor ?? null);
      const structuredContent = {
        notes: summaries,
        nextCursor,
        totalReturned: summaries.length,
      };

      const summaryText =
        summaries.length === 0
          ? "No account notes found."
          : `Found ${summaries.length} note(s):\n` +
            summaries
              .map(
                (n) =>
                  `- [${n.id}] ${n.title} (${n.category}${n.customer ? `, ${n.customer}` : ""})`
              )
              .join("\n");

      return {
        content: [{ type: "text", text: summaryText }],
        structuredContent,
      };
    }
  );

  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Fetch the full text and metadata of a single sales account note by its ID. Call list_notes first if you do not know the note ID.",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .min(1)
          .describe("The note ID returned by create_note or list_notes."),
      }),
      outputSchema: z.object({
        note: NoteSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await env.NOTES.get<NoteRecord>(noteKey(id), "json");
      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note "${id}" was not found. Call list_notes to see available note IDs.`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `${note.title} (${note.category}${note.customer ? ` - ${note.customer}` : ""})\n\n${note.content}`,
          },
        ],
        structuredContent: { note },
      };
    }
  );

  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Save a new sales account note (such as a customer call summary, follow-up reminder, or pricing request) in persistent KV storage.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("Short note title (1-120 characters)."),
        content: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe("Detailed note body (1-4000 characters)."),
        category: NoteCategorySchema.default("general").describe(
          "Note category: follow_up, pricing, order, complaint, or general."
        ),
        customer: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe("Optional customer or company name (e.g. 'Karachi Foods')."),
      }),
      outputSchema: z.object({
        note: NoteSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, content, category, customer }) => {
      const note: NoteRecord = {
        id: crypto.randomUUID(),
        title,
        content,
        category,
        customer: customer ?? null,
        createdAt: new Date().toISOString(),
      };

      await env.NOTES.put(noteKey(note.id), JSON.stringify(note));

      return {
        content: [
          {
            type: "text",
            text: `Saved note "${note.title}" with ID ${note.id} (category: ${note.category}).`,
          },
        ],
        structuredContent: { note },
      };
    }
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete a sales account note by its ID. Confirm the note ID with list_notes or get_note before calling this tool.",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .min(1)
          .describe("The note ID to permanently delete."),
      }),
      outputSchema: z.object({
        deleted: z.boolean(),
        id: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const existing = await env.NOTES.get<NoteRecord>(noteKey(id), "json");
      if (!existing) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Cannot delete: note "${id}" was not found. Call list_notes to check existing note IDs.`,
            },
          ],
        };
      }

      await env.NOTES.delete(noteKey(id));

      return {
        content: [
          {
            type: "text",
            text: `Deleted note "${existing.title}" (${id}).`,
          },
        ],
        structuredContent: { deleted: true, id },
      };
    }
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  fetch(request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler(request, _env, ctx);
  },
};
