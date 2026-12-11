import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth";
import { renderConsentPage, renderLoginPage } from "./login-ui";

export interface Env {
  NOTES: KVNamespace;
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

export interface CallerIdentity {
  userId: string;
  orgId: string;
  role: string;
}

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

function userNotesPrefix(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}:note:`;
}

function userNoteKey(orgId: string, userId: string, noteId: string): string {
  return `${userNotesPrefix(orgId, userId)}${noteId}`;
}

function noteUri(id: string): string {
  return `note://${id}`;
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

async function resolveCallerIdentity(
  db: D1Database,
  userId: string
): Promise<CallerIdentity | null> {
  const row = await db
    .prepare(
      "SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1"
    )
    .bind(userId)
    .first<{ organizationId: string; role: string }>();

  if (!row) {
    return null;
  }

  return {
    userId,
    orgId: row.organizationId,
    role: row.role,
  };
}

function createServer(
  env: Env,
  caller: CallerIdentity,
  notifyResourcesChanged: () => void
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  const prefix = userNotesPrefix(caller.orgId, caller.userId);

  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List your saved sales account notes as short summaries. Returns only notes belonging to the signed-in user in their company.",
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
      const listed = await env.NOTES.list({ prefix, limit, cursor });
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
        "Fetch the full text of one of your sales account notes by its ID. Call list_notes first if you need the note ID.",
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
      const note = await env.NOTES.get<NoteRecord>(
        userNoteKey(caller.orgId, caller.userId, id),
        "json"
      );
      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note "${id}" was not found for your account. Call list_notes to see your note IDs.`,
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
        "Create and save a new sales account note scoped to your user account and company.",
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
          .describe("Optional customer or company name."),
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

      await env.NOTES.put(
        userNoteKey(caller.orgId, caller.userId, note.id),
        JSON.stringify(note)
      );
      notifyResourcesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Saved note "${note.title}" with ID ${note.id} (resource: ${noteUri(note.id)}).`,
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
        "Permanently delete one of your sales account notes by its ID.",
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
      const key = userNoteKey(caller.orgId, caller.userId, id);
      const existing = await env.NOTES.get<NoteRecord>(key, "json");
      if (!existing) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Cannot delete: note "${id}" was not found for your account. Call list_notes to verify.`,
            },
          ],
        };
      }

      await env.NOTES.delete(key);
      notifyResourcesChanged();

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

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "Admin-only tool to list members and roles in your company workspace.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
          })
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (caller.role !== "admin" && caller.role !== "owner") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Your role is "${caller.role}". Only company admins can list company members.`,
            },
          ],
        };
      }

      const result = await env.DB.prepare(
        `SELECT m.userId as userId, u.name as name, u.email as email, m.role as role
         FROM member m
         JOIN user u ON u.id = m.userId
         WHERE m.organizationId = ?
         ORDER BY m.createdAt ASC`
      )
        .bind(caller.orgId)
        .all<{
          userId: string;
          name: string;
          email: string;
          role: string;
        }>();

      const members = result.results ?? [];
      return {
        content: [
          {
            type: "text",
            text:
              `Company ${caller.orgId} has ${members.length} member(s):\n` +
              members
                .map((m) => `- ${m.name} (${m.email}) — ${m.role}`)
                .join("\n"),
          },
        ],
        structuredContent: {
          orgId: caller.orgId,
          members,
        },
      };
    }
  );

  server.registerResource(
    "account-note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const listed = await env.NOTES.list({ prefix, limit: 50 });
        const raw = await Promise.all(
          listed.keys.map((k) => env.NOTES.get<NoteRecord>(k.name, "json"))
        );
        const notes = raw.filter((n): n is NoteRecord => n !== null);
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description: `${note.category}${note.customer ? ` - ${note.customer}` : ""} (${note.createdAt})`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account Note",
      description: "Read-only sales account note stored at note://{id}.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = String(variables.id ?? "").trim();
      const note = id
        ? await env.NOTES.get<NoteRecord>(
            userNoteKey(caller.orgId, caller.userId, id),
            "json"
          )
        : null;

      if (!note) {
        throw new ResourceNotFoundError(uri.href);
      }

      const body = [
        `Title: ${note.title}`,
        `Category: ${note.category}`,
        `Customer: ${note.customer ?? "N/A"}`,
        `Created: ${note.createdAt}`,
        "",
        note.content,
      ].join("\n");

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: body,
          },
        ],
      };
    }
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Account Notes",
      description:
        "Prepare a concise summary of your saved sales account notes, optionally filtered by tag/category.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .optional()
          .describe(
            "Optional category filter (follow_up, pricing, order, complaint, or general)."
          ),
      }),
    },
    ({ tag }) => {
      const filterLine = tag
        ? `Focus on notes matching the "${tag}" tag/category.`
        : "Include all saved account notes across categories.";

      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                "Summarize my Stockroom sales account notes.",
                filterLine,
                "First check any note://{id} resources already attached to this chat, then call list_notes (and get_note for full details if needed).",
              ].join(" "),
            },
          },
        ],
      };
    }
  );

  return server;
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    const baseUrl = (env.BETTER_AUTH_URL || url.origin).replace(/\/+$/, "");
    const resourceUrl = `${baseUrl}/mcp`;

    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }

    const auth = createAuth({
      DB: env.DB,
      BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
      BETTER_AUTH_URL: baseUrl,
    });

    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      return withCors(
        Response.json({
          resource: resourceUrl,
          authorization_servers: [baseUrl],
          scopes_supported: [
            "openid",
            "profile",
            "email",
            "offline_access",
            "notes:read",
            "notes:write",
          ],
          bearer_methods_supported: ["header"],
        })
      );
    }

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const res = await oauthProviderAuthServerMetadata(auth)(request);
      return withCors(res);
    }

    if (url.pathname === "/.well-known/openid-configuration") {
      const res = await oauthProviderOpenIdConfigMetadata(auth)(request);
      return withCors(res);
    }

    if (url.pathname === "/login") {
      return renderLoginPage(url.searchParams);
    }

    if (url.pathname === "/consent") {
      return renderConsentPage(url.searchParams);
    }

    if (url.pathname.startsWith("/api/auth")) {
      return auth.handler(request);
    }

    if (url.pathname === "/mcp") {
      const protectedHandler = requireMcpAuth(
        auth,
        async (req, claims) => {
          const userId = claims.sub;
          if (!userId) {
            return new Response("Missing token subject", { status: 401 });
          }

          const caller = await resolveCallerIdentity(env.DB, userId);
          if (!caller) {
            return Response.json(
              { error: "User is not a member of any organization." },
              { status: 403 }
            );
          }

          let handler!: ReturnType<typeof createMcpHandler>;
          handler = createMcpHandler(
            () =>
              createServer(env, caller, () => {
                handler.notify.resourcesChanged();
              }),
            { route: "/mcp" }
          );
          return handler(req, env, ctx);
        },
        { resource: resourceUrl }
      );

      return protectedHandler(request);
    }

    return new Response("Not Found", { status: 404 });
  },
};
