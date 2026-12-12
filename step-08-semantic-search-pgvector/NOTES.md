Live MCP URL: https://learn-mcp-step-08.fahadkhanreal.workers.dev/mcp

# Step 08: Search by Meaning with pgvector (Answers That Cite or Abstain)

## What Was Built

- **Neon `step-08` Branch & `pgvector` (`db/migrations/006_pgvector_policies.sql`):**
  - Enabled `vector` extension and created `policy_documents` and `policy_passages` (`embedding vector(1024)`), plus `description` and `embedding` columns on `products`.
  - Applied `FORCE ROW LEVEL SECURITY` and fail-closed `tenant_isolation` policies on both policy tables.
- **Embeddings (`src/embeddings.ts`):**
  - Uses Cloudflare Workers AI `@cf/baai/bge-m3` (1,024 dimensions) in production via `env.AI`, and a deterministic 1,024-dim test embedder for offline unit tests and CI evals.
- **Semantic Search Tools (`src/index.ts`):**
  - `search_sales_policy` (`readOnlyHint: true`) — searches `policy_passages` by cosine distance (`<=>`), returns up to 3 cited passages (`documentId:lineNumber`), or abstains (`abstained: true`) below similarity threshold `0.35`.
  - `find_products` (`readOnlyHint: true`) — searches `products` by semantic description (`"something for keeping vaccines cold"`).
  - `add_policy_document` (admin-only) — splits a policy document into one passage per line, embeds each line, and stores it under Forced RLS.
- **Retrieval Evals (`evals/retrieval.json`, `evals/run-retrieval.ts`):**
  - 12 questions across two companies (`org-alpha` and `org-beta`), measuring found-in-top-3 and abstention accuracy.

## Reflection

- **What I learned:** Keeping `vector(1024)` embeddings inside Neon Postgres under Forced RLS gives semantic search with citations and abstention without a separate vector database or new tenant leak paths.
- **What was hard and how I got past it:** Tuning the abstention threshold and building a deterministic 1,024-dim test embedder so CI evals verify retrieval and abstention without needing live AI API calls.
- **What I will learn next on my own:** Building interactive React widgets rendered inside Claude and ChatGPT chats using MCP Apps (`@modelcontextprotocol/ext-apps`) in Step 09.
