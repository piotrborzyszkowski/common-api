# bread-api — Bread Baking Assistant

Backend API for the **Bread Baking Assistant**. It accepts a bread recipe plus
photos from one or more baking stages, analyzes the bake **as a whole**, and
returns practical, actionable hints in the shape:

> **observed issue → likely cause → suggested adjustment**

This service is **stateless**: a request carries everything needed; nothing is
persisted. That keeps v1 simple and the contract stable while the analysis
engine evolves.

> Implements ClickUp task **869dp2ku5** — "Add bake analysis endpoint for Bread
> Baking Assistant".

---

## Endpoint

### `POST /v1/bake-analysis`

Analyze a recipe + stage-tagged photos and return holistic hints. **Synchronous**
in v1 (see [Decisions](#decisions)).

Auxiliary, no-auth endpoints: `GET /health`, `GET /metrics`.

#### Request body

```jsonc
{
  "recipe": {                          // required (fields within are optional)
    "name": "Weekend sourdough",
    "breadType": "sourdough",
    "flours": [{ "type": "bread", "percent": 90 }, { "type": "whole_wheat", "percent": 10 }],
    "hydrationPct": 75,                // total water as % of flour weight
    "leavening": { "type": "sourdough", "amountPct": 20 },  // type: sourdough | commercial_yeast | mixed
    "saltPct": 2,
    "bulkFermentation": { "durationMin": 300, "temperatureC": 25 },
    "proof": { "durationMin": 120, "temperatureC": 5, "method": "fridge" },  // method: room | fridge
    "bake": { "temperatureC": 240, "durationMin": 40, "steam": true },
    "notes": "kitchen was warm"
  },
  "stagePhotos": [                     // required, non-empty; partial coverage allowed
    {
      "stage": "crumb",                // see stage ids below
      "imageRef": { "url": "https://.../crumb.jpg" },   // OR { "base64": "...", "mimeType": "image/jpeg" }
      "caption": "holes look too large"
    }
  ],
  "metadata": {                        // optional
    "ambientTemperatureC": 24,
    "ambientHumidityPct": 60,
    "altitudeM": 100,
    "ovenType": "dutch_oven",          // deck | convection | dutch_oven | home
    "experienceLevel": "beginner",     // beginner | intermediate | advanced
    "observations": ["holes too large", "crust pale"]   // free-text issues the baker noticed
  }
}
```

**Stage identifiers** (aligned with the app's stage-based capture flow):

`mix` · `after_kneading` · `after_bulk` · `shaped` · `before_baking` ·
`scoring` · `baked` · `crumb`

**Photos** are passed by reference (`url`) or inline (`base64`) — **not**
multipart — so the JSON contract stays storage-agnostic. The v1 engine does not
decode pixels (see [Decisions](#decisions)); it reasons over recipe signals and
any text in `metadata.observations` and per-photo `caption`. A future vision
engine reads the same `imageRef` without a contract change.

#### Response `200`

```jsonc
{
  "analysisId": "f4c1...",
  "status": "completed",               // async-ready: a future job model can return "processing"
  "generatedAt": "2026-06-12T10:00:00.000Z",
  "engine": { "name": "rules", "version": "1.0.0" },
  "stagesAnalyzed": ["crumb"],
  "result": {
    "summary": "Detected 1 potential issue across the bake. Top concern: ...",
    "hints": [
      {
        "code": "open_crumb_overproof",   // stable taxonomy code, or null for freeform
        "severity": "medium",             // info | low | medium | high
        "observation": "Crumb shows oversized, irregular holes (over-open structure).",
        "likelyCause": "Over-fermentation — too much leavening and/or an over-long/warm bulk.",
        "suggestedAdjustment": "Reduce the levain/yeast or shorten the bulk; watch dough cues...",
        "confidence": 0.8,                // 0..1
        "evidence": { "stages": ["crumb"], "signals": ["observation: oversized/irregular holes"] }
      }
    ],
    "warnings": ["No \"crumb\" photo provided — crumb-structure diagnosis is limited."]
  }
}
```

#### Errors

Consistent JSON: `{ "error": string, "code": string, "details"?: [...] }`.

| Status | `code`              | When                                                        |
| ------ | ------------------- | ----------------------------------------------------------- |
| 400    | `bad_request`       | validation failed — `details[]` lists every field problem   |
| 401    | `unauthorized`      | app-key auth enabled and key missing/invalid                |
| 413    | `payload_too_large` | body or an inline image exceeds limits                      |
| 429    | `rate_limited`      | rate limiting enabled and limit exceeded                    |
| 500    | `internal_error`    | unexpected                                                  |

Validation `details` are per-field and reported **all at once**, e.g.:

```json
{ "error": "Request validation failed", "code": "bad_request",
  "details": [
    { "field": "stagePhotos[0].stage", "message": "must be one of: mix, after_kneading, ..." },
    { "field": "stagePhotos[0].imageRef", "message": "must provide either \"url\" or \"base64\"" }
  ] }
```

---

## Decisions

These resolve the task's open questions and satisfy its acceptance criteria.

| Question | Decision (v1) |
| --- | --- |
| **Sync vs async** | **Synchronous.** The v1 engine is an in-process rules engine — no model calls, no pixel decoding — so latency is negligible and the simpler client flow wins. The response envelope (`analysisId` + `status` + `generatedAt`) is deliberately async-shaped: a future heavy/vision engine can return `status: "processing"` and add a polling `GET /v1/bake-analysis/:analysisId` **without breaking this contract**. |
| **Photo transport** | **References (`url`) or inline `base64`**, not multipart — keeps the contract stable regardless of where photos live (S3, CDN, device). |
| **Analysis engine** | **Deterministic rules, hybrid-ready.** Lives behind an engine gateway (`services/analysisEngine.ts`) selected by `BREAD_ANALYSIS_ENGINE`. An AI/vision engine swaps in via config with no contract change. |
| **Stage coverage** | **Partial allowed.** ≥1 stage photo required; missing stages produce `warnings`, not errors. Unknown/duplicate stages are explicit 400s. |
| **Auth / rate-limit** | **Present but opt-in.** Off by default ("internal/private first"); enabled purely via config (`BREAD_APP_KEYS`, `BREAD_RATE_LIMIT_ENABLED`) when the endpoint is exposed publicly. |
| **Hint taxonomy** | **Hybrid.** Each hint carries a stable `code` when it maps to a known pattern, else `null` for freeform — plus `confidence` and `evidence`. The taxonomy will grow; clients must tolerate unknown codes. |
| **Recipe schema** | Defined as the v1 contract above. All fields optional except the `recipe` object itself, because partial recipes are realistic. |

### v1 hint taxonomy

`open_crumb_overproof` · `dense_crumb_underproof` · `flat_loaf_overproof` ·
`pale_crust_low_heat` · `dark_crust_high_heat` · `poor_scoring_blowout` ·
`high_hydration_handling` · `low_salt`

Rules fire holistically — combining recipe parameters, captured stages, and
baker-supplied text — rather than judging any photo in isolation.

---

## Local development

```bash
npm install
npm run dev          # http://localhost:3004  (rules engine)
npm test             # jest (uses the deterministic 'mock' engine by default)
npm run build        # tsc → dist/
```

Configuration is via env vars — see [`.env.example`](./.env.example). Nothing is
required; defaults run the service open, unauthenticated, on the `rules` engine.

### Quick check

```bash
curl -s localhost:3004/v1/bake-analysis -H 'content-type: application/json' -d '{
  "recipe": { "leavening": { "type": "sourdough", "amountPct": 30 },
              "bulkFermentation": { "durationMin": 420, "temperatureC": 28 }, "saltPct": 2 },
  "stagePhotos": [{ "stage": "crumb", "imageRef": { "url": "https://example.com/crumb.jpg" },
                    "caption": "holes too large" }]
}' | jq
```

---

## Notes / follow-ups

- **Deploy wiring is a follow-up.** This service builds (`tsc`) and ships in a
  container (`Dockerfile`, port `3004`) and is added to the CI build matrix, but
  it is **not** yet wired into the Terraform/ECS/nginx deploy pipeline. That
  infra step is out of scope for the contract-focused v1 task.
- The rules engine is a starting point. Because it sits behind the engine
  gateway and only consumes the public contract, it can be tuned or replaced by
  an AI/vision engine independently of the client.
