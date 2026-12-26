# Kanbot API

Express 5 + TypeScript. JSON-file database. JWT auth. AI assistant through any OpenAI-compatible API, with a free built-in mock.

```bash
npm install
cp .env.example .env
npm run smoke    # end-to-end test of every endpoint on a temp DB
npm run typecheck
```

- **API reference:** [docs/IMPLEMENTATION-PLAN.en.md §4](../docs/IMPLEMENTATION-PLAN.en.md#4-backend-api-design)
- **Types (the contract):** [`src/types/api.ts`](src/types/api.ts). Copy this file into the frontend.
- **Local startup:** Set `DATA_FILE` to an existing, valid, isolated JSON file before running `npm run dev`. The user-data and backup directories remain protected. Startup checks the target before listening.
- **Demo data:** `npm run seed` exits with `SEED_DISABLED`. The account, projects, sprints and tasks are preserved as an in-memory recipe in [seed-data.ts](src/scripts/seed-data.ts).
- **Storage design and recovery:** [storage-design.md](src/db/storage-design.md).

## AI configuration

| `.env` | Behaviour |
|---|---|
| `AI_API_KEY` empty (default) | **Mock mode**: rule-based answers, instant, free, offline. `GET /api/ai/status` → `{ "mode": "mock" }` |
| `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL` set | **Real LLM** via `POST {AI_BASE_URL}/chat/completions` (OpenRouter, Groq, Gemini, Ollama… see `.env.example`) |

The server validates everything the model returns: enums are coerced, story points are snapped to 1/2/3/5/8/13, sprint plans only contain real backlog ids within capacity. If the model returns unusable JSON for todos or a plan, the mock result is used instead. AI routes are limited to 20 requests per minute per user.

## Structure

```
src/
├── app.ts / index.ts        # express app, routes mounting, startup
├── config/env.ts            # validated environment
├── types/api.ts             # API contract (shared with the client)
├── composition.ts          # validates target and wires one Storage instance
├── db/                     # storage contract, record types, JSON adapter and transactions
├── services/                # board reads/writes, ordering, stats and API views
├── routes/                  # auth, projects, todos, sprints, ai (+ zod schemas)
├── ai/                      # client.ts (OpenAI-compatible fetch), assistant.service.ts (real + mock)
├── middleware/              # auth, validation, errors, request logger
├── lib/                     # jwt, password hashing, errors
└── scripts/                 # seed.ts, smoke.ts
```
## Storage web application

The application defaults to JSON. See [PostgreSQL application integration](src/db/postgres/application-design.md) for storage selection, readiness, isolated migration setup and the B3.4 PowerShell verification commands.

