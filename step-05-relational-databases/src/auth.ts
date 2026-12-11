import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";

export interface AuthEnv {
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

export function createAuth(env: AuthEnv) {
  const baseUrl = (env.BETTER_AUTH_URL || "http://localhost:8787").replace(
    /\/+$/,
    ""
  );
  const resourceUrl = `${baseUrl}/mcp`;

  const cliStubStmt = {
    bind: () => cliStubStmt,
    all: async () => ({
      results: [],
      success: true,
      meta: { changes: 0, last_row_id: 0 },
    }),
    first: async () => null,
    run: async () => ({
      results: [],
      success: true,
      meta: { changes: 0, last_row_id: 0 },
    }),
    raw: async () => [],
  };

  const database =
    env.DB ??
    ({
      prepare: () => cliStubStmt,
      batch: async () => [],
      exec: async () => ({}),
    } as unknown as D1Database);

  return betterAuth({
    baseURL: baseUrl,
    secret: env.BETTER_AUTH_SECRET,
    database,
    emailAndPassword: {
      enabled: true,
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            if (!env.DB) return;
            const existing = await env.DB.prepare(
              "SELECT organizationId FROM member WHERE userId = ? LIMIT 1"
            )
              .bind(user.id)
              .first<{ organizationId: string }>();

            if (existing) return;

            const orgId = crypto.randomUUID();
            const memberId = crypto.randomUUID();
            const now = new Date().toISOString();
            const slugBase =
              user.email
                .split("@")[0]
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-|-$/g, "") || "personal";
            const slug = `${slugBase}-${orgId.slice(0, 6)}`;
            const orgName = `${user.name || slugBase}'s Workspace`;

            await env.DB.batch([
              env.DB.prepare(
                "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
              ).bind(orgId, orgName, slug, now),
              env.DB.prepare(
                "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
              ).bind(memberId, orgId, user.id, "admin", now),
            ]);
          },
        },
      },
    },
    plugins: [
      jwt(),
      organization(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: resourceUrl,
        allowDynamicClientRegistration: true,
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "notes:read",
          "notes:write",
        ],
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}
