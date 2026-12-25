import { createAuth } from "./auth";

// CLI-only entrypoint for `npx auth generate --config src/auth-cli.ts`.
export const auth = createAuth({
  DB: undefined as unknown as D1Database,
  BETTER_AUTH_SECRET: "cli-placeholder-secret-at-least-32-chars",
  BETTER_AUTH_URL: "http://localhost:8787",
});
