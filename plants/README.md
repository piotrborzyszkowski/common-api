# plants-api

Plantera backend: Areas, Plants, Species catalog, and the AI endpoints
(identify / suggest / care-plan). Express + DynamoDB + Cognito JWT auth,
served behind the shared nginx router under the `/plants/*` prefix.

## Endpoints

| Area | Routes |
|---|---|
| Health/metrics | `GET /health`, `GET /metrics` (no auth) |
| Areas | `POST/GET /v2/areas`, `GET/PATCH /v2/areas/:id`, `POST /v2/areas/:id/archive` |
| Plants | `POST/GET /v2/plants`, `GET/PATCH /v2/plants/:id`, `POST /v2/plants/:id/mark-planted` |
| Species | `GET /v2/species`, `GET /v2/species/:id` (public catalog) |
| AI (F1–F3) | `POST /v2/ai/identify`, `POST /v2/ai/suggest`, `POST /v2/ai/care-plan` |
| AI (legacy) | `POST /v2/plants/:id/analyze`, `POST /v2/plants/:id/analysis/decision` |

The AI client contract (request/response schemas, errors, limits) is
documented in [`docs/AI_API.md`](./docs/AI_API.md) — that file is what gets
handed to the mobile-app agent. Deployment runbook:
[`../docs/PLANTS_AI_DEPLOY.md`](../docs/PLANTS_AI_DEPLOY.md).

## AI architecture

- `src/routes/v2/ai.ts` — validation, per-user daily quota, error mapping
  (`400/401/413/422/429/502`, envelope always `{ "error": "..." }`).
- `src/services/aiService.ts` — provider-agnostic gateway. Providers:
  `openai` (chat completions, vision via data-URL image parts, strict
  structured outputs) and `mock` (deterministic, network-free; default under
  `NODE_ENV=test`). Owns the post-processing the client must be able to rely
  on: candidate score clamping/sorting and the **care-plan cadence clamp**
  (`every_n_weeks >= 1`, `times_per_week` 1–7 — a zero step would freeze the
  client's occurrence generator).
- `src/llm/` — prompts, structured-output JSON schemas, and domain types
  (field-for-field copies of the mobile app's models).
- `src/services/openAiSecret.ts` — resolves the OpenAI key from AWS Secrets
  Manager via the task role (10-min cache), falling back to env for local dev.

## Configuration

Core: `PORT` (3002), `AWS_REGION`, `DYNAMODB_MAIN_TABLE`,
`DYNAMODB_AI_PENDING_TABLE`, `DYNAMODB_ENDPOINT` (local),
`COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`.

AI (`src/config/ai.ts`):

| Env | Default | Meaning |
|---|---|---|
| `PLANTS_AI_PROVIDER` | `openai` (`mock` under test) | provider selection |
| `PLANTS_AI_MODEL` | `gpt-5.4-mini` | OpenAI-compatible model id (vision + structured outputs) |
| `PLANTS_AI_API_KEY_SECRET_ID` | — | Secrets Manager secret (deployed) |
| `PLANTS_AI_API_KEY` / `OPENAI_API_KEY` | — | local-dev key fallback |
| `PLANTS_AI_REASONING_EFFORT` | `low` | reasoning effort for gpt-5.x models |
| `PLANTS_AI_MAX_OUTPUT_TOKENS` | `8000` | output-token ceiling per call |
| `PLANTS_AI_TIMEOUT_MS` | `90000` | upstream request timeout |
| `PLANTS_AI_DAILY_LIMIT` | `20` | shared per-user daily quota for /v2/ai |
| `PLANTS_AI_MAX_PHOTO_B64_BYTES` | 10 MB | max accepted photo payload |
| `AI_ANALYSIS_DAILY_LIMIT` | `10` | legacy analyze-flow quota |

## Development

```bash
npm ci
npm run dev                                            # ts-node, port 3002
npx jest tests/aiService.test.ts tests/ai-api.test.ts  # network/DB-free tests
npm test                                               # full suite — needs DynamoDB Local:
                                                       #   docker run -p 8000:8000 amazon/dynamodb-local
```

To hit the real model locally: `PLANTS_AI_PROVIDER=openai OPENAI_API_KEY=sk-... npm run dev`.
