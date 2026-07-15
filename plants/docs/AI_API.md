# Plantera AI API — Client Contract

**Audience:** the mobile-app agent/engineer integrating the AI features.
**Status:** implemented and deployed with the plants backend (`plants-api`).
This document is self-contained — everything the client needs is here.

The AI layer turns photos and free text into structured data that drops
directly into the app's domain models (`PlantAISuggestion`,
`CreateReminderInput`) with **no translation**: field names and enum values in
the responses match the app's types exactly.

Implemented functions (handoff F1–F3):

| # | Function | Endpoint |
|---|---|---|
| F1 | `identify_plant` | `POST /v2/ai/identify` |
| F2 | `suggest_plants_for_area` | `POST /v2/ai/suggest` |
| F3 | `generate_care_plan` | `POST /v2/ai/care-plan` |

F4–F12 from the feature catalog (diagnose, parse-reminder, analyze-area,
placement, digest, chat, species enrichment, safety, growth review) are **not
implemented yet**; their prompts/schemas live in the handoff spec and will be
added behind the same conventions.

---

## 1. Base URL & routing

The public gateway serves the plants API under the `/plants` prefix, which is
stripped before it reaches the service:

```
https://<api-host>/plants/v2/ai/identify
https://<api-host>/plants/v2/ai/suggest
https://<api-host>/plants/v2/ai/care-plan
```

(When talking to the service directly, e.g. locally, drop the `/plants`
prefix: `http://localhost:3002/v2/ai/identify`.)

## 2. Auth

Every AI endpoint requires a **Cognito access token** (same user pool as the
rest of the plants v2 API):

```
Authorization: Bearer <cognito-access-jwt>
```

Missing/invalid token → `401 { "error": "..." }`.

## 3. Global conventions

- **Content type:** `application/json` for requests and responses.
- **Locale:** every request accepts an optional `locale` (BCP-47-ish string,
  default `"en"`). All user-visible text in the response is written in that
  locale.
- **Photos** are sent as **raw base64** in the JSON body (`photoBase64`, *no*
  `data:` prefix) together with `mediaType`. Constraints:
  - `mediaType` whitelist: `image/jpeg`, `image/png`, `image/webp`, `image/gif`;
  - `photoBase64` max length **10 MB** (400 above that);
  - request body limit **15 MB** (413 above that).
- **Voice notes:** the API takes **transcripts only** (`voiceTranscript`
  string). Transcribe on device before calling.
- **Quota:** all three endpoints share one per-user **daily quota**
  (default 20 calls/day, server-configurable). Exceeding it → `429`.
- **Timeouts:** calls typically complete in a few seconds but may take tens of
  seconds. Set the client HTTP timeout to **≥ 60 s** and show a progress state.
- **matchScore mapping** (client display): `>= 80` → "Perfect", `>= 50` →
  "Good", else "OK".

### Error envelope (all endpoints)

Errors are always `{ "error": "<message>" }` (429 additionally carries
`used`/`limit`):

| HTTP | Condition | Body |
|---|---|---|
| 400 | Bad request body / validation failure | `{ "error": "<what's wrong>" }` |
| 401 | Missing/invalid JWT | `{ "error": "..." }` |
| 413 | Body larger than 15 MB | `{ "error": "Request body too large" }` |
| 422 | Model refused the request | `{ "error": "The AI could not process this request" }` |
| 429 | Daily AI quota exceeded | `{ "error": "Daily AI quota exceeded", "used": 20, "limit": 20 }` |
| 502 | Upstream AI/model/network failure | `{ "error": "AI service unavailable" }` |
| 500 | Unexpected server error | `{ "error": "Internal server error" }` |

Client guidance: treat 422 as "try different input" (different photo/wording),
502 as retryable (with backoff), 429 as "come back tomorrow / upsell".

---

## 4. F1 — Identify a plant · `POST /v2/ai/identify`

Identify a plant the user **has** from a photo and/or description; returns
ranked candidates.

### Request body

```jsonc
{
  "photoBase64": "<base64>",      // optional — raw base64, no data: prefix
  "mediaType": "image/jpeg",      // required iff photoBase64 present (whitelist above)
  "textNote": "string",           // optional
  "voiceTranscript": "string",    // optional
  "areaName": "string",           // optional (the plant's area)
  "areaDescription": "string",    // optional
  "climateContext": "string",     // optional (hemisphere/climate/forecast)
  "locale": "en"                  // optional, default "en"
}
```

**Validation:** at least one of `photoBase64`, `textNote`, `voiceTranscript`
is required (else 400).

### Response `200`

```jsonc
{
  "candidates": [ PlantAISuggestion, ... ]   // 3-7 items, sorted by matchScore desc
}
```

`PlantAISuggestion` (exact field names/enums; matches the app model):

```typescript
interface PlantAISuggestion {
  name: string;               // common display name
  species: string;            // botanical (Latin) name
  matchScore: number;         // integer 0-100 — identification confidence
  notes: string;
  watering: string;           // actionable: interval + method
  light: string;
  otherCare: string;
  difficulty: "Easy" | "Moderate" | "Hard";
  heightRange: string;        // e.g. "30–60 cm"
  soilType: string;
  phMin: number;
  phMax: number;
  phDescriptor: string;       // e.g. "slightly acidic"
}
```

Behavioral guarantees:

- Never an empty list on success: weak evidence yields low-confidence
  candidates whose `notes` say what extra evidence would help.
- If the photo contains no plant at all: a single candidate with
  `matchScore: 0`, `name: "Unknown"`, and `notes` explaining what was seen.
- `matchScore` is server-clamped to an integer in 0–100 and the array is
  sorted best-first.

### Example

```bash
curl -X POST "https://<api-host>/plants/v2/ai/identify" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "textNote": "Large glossy leaves with natural holes, indoor pot",
    "areaName": "Living room",
    "locale": "en"
  }'
```

---

## 5. F2 — Suggest plants for an area · `POST /v2/ai/suggest`

"Want" mode: recommend plants that would thrive in an area and match the
user's wishes. Same response shape as F1 — here `matchScore` means
**suitability for the area** (0–100), not identification confidence.

### Request body

```jsonc
{
  "photoBase64": "<base64>",      // optional — a photo of the AREA
  "mediaType": "image/jpeg",      // required iff photoBase64 present
  "areaName": "string",           // optional
  "areaDescription": "string",    // optional
  "existingPlants": ["string"],   // optional — plant names already in the area
  "textNote": "string",           // optional — the user's wishes
  "voiceTranscript": "string",    // optional
  "climateContext": "string",     // optional
  "locale": "en"                  // optional
}
```

All fields optional (an empty body returns generic recommendations for a
typical home). `existingPlants`, when present, must be an array of strings.

### Response `200`

`{ "candidates": PlantAISuggestion[] }` — 5–10 recommendations, best fit
first. Care fields describe care **in the target location** specifically. If
the user's wishes conflict with the conditions, the closest realistic options
are returned with the compromise stated in `notes`.

---

## 6. F3 — Generate a care plan · `POST /v2/ai/care-plan`

Turn one plant (+ its area + climate) into a ready-to-insert reminder
schedule.

### Request body

```jsonc
{
  "plant": { /* full plant object (JSON) */ },     // REQUIRED, non-null object
  "area": { /* area object */ },                   // optional (or null)
  "existingReminders": [ /* reminder objects */ ], // optional — used to avoid duplicates
  "climateContext": "string",                      // optional
  "locale": "en"                                   // optional
}
```

**Validation:** `plant` must be a non-null, non-array object (else 400).
`plant`/`area`/`existingReminders` are passed through to the model as-is, so
send whatever your local models hold — richer objects give better plans.

### Response `200`

```jsonc
{
  "plan_summary": "string",        // 2-4 sentences, show before the user accepts
  "reminders": [ CarePlanReminder, ... ]   // 2-6 items
}
```

`CarePlanReminder` maps 1:1 onto the app's `CreateReminderInput` (the client
injects `plant_id`/`plant_name`):

```typescript
type ReminderCategory =
  | "pruning" | "fertilizing" | "watering" | "winter_maintenance" | "other";
type ReminderPatternType = "EVERY_N_WEEKS" | "TIMES_PER_WEEK";

interface CarePlanReminder {
  category: ReminderCategory;
  short_name: string;             // imperative, <= 30 chars
  description: string;
  pattern_type: ReminderPatternType;
  every_n_weeks: number | null;   // set iff EVERY_N_WEEKS; integer >= 1
  times_per_week: number | null;  // set iff TIMES_PER_WEEK; integer 1-7
  start_month_day: string;        // "MM-DD"
  end_month_day: string;          // "MM-DD" (window may wrap year-end, e.g. 11-01..02-28)
  time_of_day: string;            // "HH:MM" 24h (default "09:00")
}
```

**Server-side cadence guarantee (rely on this):** the server clamps every
reminder after parsing — `every_n_weeks >= 1`, `times_per_week` in 1–7, both
integers, the field not used by the chosen `pattern_type` is `null`, and
`time_of_day` is always valid `"HH:MM"`. The client's occurrence generator
will never receive a zero/negative step from this API. (Belt-and-braces
client-side validation before insert is still good practice.)

### Example

```bash
curl -X POST "https://<api-host>/plants/v2/ai/care-plan" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "plant": { "name": "Monstera", "species": "Monstera deliciosa",
               "watering": "user waters every 10 days" },
    "area": { "name": "Living room", "description": "bright, east-facing" },
    "climateContext": "northern hemisphere, temperate",
    "locale": "en"
  }'
```

---

## 7. Notes for the client integration

- **Model/provider** is a server-side concern (OpenAI models, configured per
  environment). The client contract above does not change when the model does.
- The older `POST /v2/plants/:plantId/analyze` + `/analysis/decision` flow
  still exists but is **legacy**; new AI work should call `/v2/ai/*`.
- Pagination for F1/F2 candidate lists is not implemented; the full (3–10
  item) list is returned in one response. Slice client-side if needed.
- Responses are generated per request and not cached server-side; identical
  requests may yield different (equally valid) results.
