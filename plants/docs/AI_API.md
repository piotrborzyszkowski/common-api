# Plantera AI API — Client Contract

**Audience:** the mobile-app agent/engineer integrating the AI features.
**Status:** implemented and deployed with the plants backend (`plants-api`).
**Contract version:** v3 (responses carry `"schemaVersion": 3`).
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

### What v3 added

1. A **`conditions`** request object (indoor/outdoor + humidity / climate zone /
   wind) so the model reasons about the user's real situation.
2. A structured **`care`** block on every candidate — watering cadence, sun,
   soil, humidity, temperature, toxicity, and (outdoors only) winter hardiness
   and pot sizing — so reminders and icons come from enums, never from parsing
   prose.
3. **`placement`** and **`constraints`** on suggest, for the micro-conditions of
   one spot and for hard filters (pet-safe, pot-only, must-survive-winter).

v3 is **additive**: every v2 prose field (`watering`, `light`, `soilType`, …)
is still present and still populated, so a pre-v3 client keeps working. All new
request fields are optional. Existing clients need no change; new clients
should read `care` and treat the prose fields as display summaries.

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
  locale — including every free-text field inside `care`.
- **Photos** are sent as **raw base64** in the JSON body (`photoBase64`, *no*
  `data:` prefix) together with `mediaType`. Constraints:
  - `mediaType` whitelist: `image/jpeg`, `image/png`, `image/webp`, `image/gif`;
  - `photoBase64` max length **10 MB** (400 above that);
  - request body limit **15 MB** (413 above that);
  - the photo must actually decode as an image — corrupt or truncated data gets
    `400 { "error": "Could not decode image: ..." }` and does **not** consume quota.
- **Photos are downsized server-side** to fit a 2048x2048 box (aspect ratio
  preserved, never upscaled, EXIF orientation applied, re-encoded as JPEG)
  before reaching the model. You do not need to resize to exact dimensions, and
  `mediaType` may be any whitelisted type regardless of what the server re-encodes
  to. **You should still downsize on device** — a 4032x3024 photo loses ~88% of
  its bytes at 2048, and that saving is the user's upload time and mobile data.
  Sending ~2048px already-JPEG images is the sweet spot.
- **Voice notes:** the API takes **transcripts only** (`voiceTranscript`
  string). Transcribe on device before calling.
- **Quota:** all three endpoints share one per-user **daily quota**
  (default 20 calls/day, server-configurable). Exceeding it → `429`.
  Validation failures (400) never consume quota.
- **Timeouts:** calls typically complete in a few seconds but may take tens of
  seconds. Set the client HTTP timeout to **≥ 60 s** and show a progress state.
- **matchScore mapping** (client display): `>= 80` → "Perfect", `>= 50` →
  "Good", else "OK".
- **Units:** metric throughout — centimetres, litres, °C. Convert for display.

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

Validation errors name the offending path, e.g.
`{ "error": "conditions.outdoor.climateZone.zone must be a non-empty string (max 8 chars)" }`.

Client guidance: treat 422 as "try different input" (different photo/wording),
502 as retryable (with backoff), 429 as "come back tomorrow / upsell".

---

## 4. Local conditions (shared request object)

Optional on all three endpoints, and the single biggest quality lever in the
API — without it the model cannot judge winter hardiness or humidity fit, and
the outdoor-only care blocks come back `null`.

```typescript
interface LocalConditions {
  setting: "indoor" | "outdoor";        // REQUIRED

  // REQUIRED iff setting === "indoor" (and must be absent otherwise)
  indoor?: {
    humidity: {
      level: "dry" | "average" | "humid";  // dry <40%, average 40-60%, humid >60%
      percent?: number;                    // 0-100, only if the user has a hygrometer
    };
  };

  // REQUIRED iff setting === "outdoor" (and must be absent otherwise)
  outdoor?: {
    climateZone: {
      system: "USDA" | "RHS" | "other";
      zone: string;                        // e.g. "7b", "H4" — max 8 chars, non-empty
    };
    windExposure: "sheltered" | "normal" | "windy";
  };

  hemisphere?: "northern" | "southern";    // defaults to northern when omitted
}
```

**Validation is strict on the branch:** sending `outdoor` with
`setting: "indoor"` (or vice versa) is a `400`, not a silent ignore — a
mismatched branch almost always means the client's state is confused.

The legacy free-text `climateContext` field still works and is appended to the
prompt verbatim; use `conditions` instead for anything the app can model.

## 5. Structured care (shared response object)

Every candidate from F1 and F2 carries a `care` object:

```typescript
interface CandidateCare {
  watering: WateringSpec;
  sun: SunExposureSpec;
  soil: SoilSpec;
  humidity: HumiditySpec;
  temperature: TemperatureSpec;
  toxicity: ToxicitySpec;
  winter: WinterSpec | null;      // null unless conditions.setting === "outdoor"
  container: ContainerSpec | null; // null unless conditions.setting === "outdoor"
}
```

`care` itself is `CandidateCare | null`. It is null only if the provider
returned an unusable block — treat that as "no structured care available" and
fall back to the prose fields. **It is all-or-nothing by design**: the server
never fabricates partial care data, so one null check covers the whole block.

### 5.1 WateringSpec — drives reminders and the drop icon

```typescript
interface WateringSpec {
  need: "low" | "moderate" | "high";        // → 1/2/3 drop icons
  patternType: "EVERY_N_DAYS" | "TIMES_PER_WEEK";
  everyNDays: number | null;                // integer 1-60, set iff EVERY_N_DAYS
  timesPerWeek: number | null;              // integer 1-7,  set iff TIMES_PER_WEEK
  winterFactor: number;                     // 0-4, multiplier on the INTERVAL
  amount: "light" | "moderate" | "thorough";
  method: "top" | "bottom" | "soak_and_dry" | "keep_evenly_moist" | "misting_only";
  checkBeforeWatering: string;              // localized, e.g. "let top 2-3 cm dry out first"
}
```

`winterFactor` multiplies the **interval**, not the frequency: `1` = unchanged,
`2` = half as often, `0` = **stop watering entirely** during dormancy. Handle
`0` explicitly — it means suspend the reminder, not "water every 0 days".

**Server-side cadence guarantee (rely on this):** exactly one of
`everyNDays`/`timesPerWeek` is non-null, matching `patternType`; both are
integers in range; `winterFactor` is within 0–4. The client's occurrence
generator will never receive a zero or negative step from this API.

### 5.2 SunExposureSpec — drives the sun icon

```typescript
interface SunExposureSpec {
  category: "full_sun" | "partial_sun" | "bright_indirect" | "partial_shade" | "full_shade";
  minDirectHours: number;          // 0-24
  maxDirectHours: number | null;   // null = no upper bound; always >= minDirectHours
  toleratesMiddaySun: boolean;     // false = scorch risk behind glass / in open beds
}
```

Derive icons from `category` only — never from the prose `light` string.

### 5.3 SoilSpec

```typescript
interface SoilSpec {
  types: Array<"loam" | "sandy" | "clay" | "chalky" | "silty" | "peat"
             | "standard_potting_mix" | "cactus_mix" | "orchid_bark" | "ericaceous">;
  drainage: "tolerates_wet" | "moderate" | "well_drained" | "very_well_drained";
  phMin: number;                   // 0-14, always <= phMax
  phMax: number;
  phDescriptor: string;            // localized, e.g. "slightly acidic"
  amendment: string | null;        // localized tip, e.g. "mix in 30% perlite"
}
```

`types` is best-first and de-duplicated; unknown media are dropped, so it can
be an empty array — render nothing rather than a placeholder in that case.
It shares its vocabulary with `AreaItem.soilType`, so it can be matched
against the user's areas.

### 5.4 HumiditySpec & TemperatureSpec

```typescript
interface HumiditySpec {
  preferred: "dry" | "average" | "humid";
  toleratesDryAir: boolean;
  boost: "none" | "occasional_misting" | "pebble_tray" | "humidifier" | null; // null outdoors
}

interface TemperatureSpec {
  idealMinC: number;               // always <= idealMaxC
  idealMaxC: number;
  survivalMinC: number;            // always <= idealMinC — absolute damage floor
}
```

`survivalMinC` is what a future "frost tonight, bring it in" notification keys
off; it is not the comfortable minimum.

### 5.5 ToxicitySpec

```typescript
interface ToxicitySpec {
  toxicToCats: boolean;
  toxicToDogs: boolean;
  toxicToHumans: boolean;
  notes: string | null;            // localized; non-null only when a flag is true
}
```

The server clears `notes` when nothing is toxic, so a non-null `notes` is
always a real warning worth showing.

### 5.6 WinterSpec — outdoors only

```typescript
interface WinterSpec {
  survivesWinterOutdoors: boolean;      // judged against the user's stated zone
  hardyToZone: string | null;           // in the user's zone system, e.g. "6a"
  needsCover: boolean | null;           // non-null iff survivesWinterOutdoors
  coverMethod: "mulch" | "fleece_wrap" | "move_to_sheltered_spot" | null;
  canOverwinterIndoors: boolean | null; // non-null iff !survivesWinterOutdoors
  overwintering: {                      // non-null iff canOverwinterIndoors
    minTempC: number;
    maxTempC: number;                   // always >= minTempC
    light: "dark_ok" | "bright";
    notes: string;                      // localized: watering during storage etc.
  } | null;
  borderline: boolean;                  // within ~1 zone of the limit
}
```

The two branches are **mutually exclusive and server-enforced**, so the client
can switch on `survivesWinterOutdoors` without defensive checks:

| `survivesWinterOutdoors` | Non-null fields | Null fields |
|---|---|---|
| `true` | `needsCover` (+ `coverMethod` when covering) | `canOverwinterIndoors`, `overwintering` |
| `false` | `canOverwinterIndoors` (+ `overwintering` when possible) | `needsCover`, `coverMethod` |

`borderline: true` always comes with `needsCover: true` — render it as "hardy
here, but protect to be safe" rather than an unqualified yes.

`winter` is `null` when the verdict was unreadable. That means **unknown** —
show nothing. It never means "not hardy": the server refuses to guess a
hardiness verdict, because a wrong one gets a plant killed.

### 5.7 ContainerSpec — outdoors only

```typescript
interface ContainerSpec {
  potSuitable: boolean;
  minPot: {                        // non-null iff potSuitable
    diameterCm: number;            // 5-200
    depthCm: number;               // 5-200
    volumeL: number | null;
  } | null;
  frostProofPotNeeded: boolean | null;  // non-null iff potSuitable
  notes: string | null;
}
```

`frostProofPotNeeded` matters alongside `winter`: a plant can be hardy in the
ground yet die in a pot that freezes through.

---

## 6. F1 — Identify a plant · `POST /v2/ai/identify`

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
  "conditions": LocalConditions,  // optional — see §4; unlocks winter/container
  "climateContext": "string",     // optional legacy free text
  "locale": "en"                  // optional, default "en"
}
```

**Validation:** at least one of `photoBase64`, `textNote`, `voiceTranscript`
is required (else 400).

### Response `200`

```jsonc
{
  "schemaVersion": 3,
  "candidates": [ PlantAISuggestion, ... ]   // 3-7 items, sorted by matchScore desc
}
```

```typescript
interface PlantAISuggestion {
  name: string;               // common display name
  species: string;            // botanical (Latin) name
  matchScore: number;         // integer 0-100 — identification confidence
  notes: string;
  // v2 prose fields — display summaries, kept for backward compatibility
  watering: string;
  light: string;
  otherCare: string;
  difficulty: "Easy" | "Moderate" | "Hard";
  heightRange: string;        // e.g. "30–60 cm"
  soilType: string;
  phMin: number;
  phMax: number;
  phDescriptor: string;
  // v3
  care: CandidateCare | null;      // see §5
  disambiguation: string | null;   // identify only — see below
}
```

Behavioral guarantees:

- Never an empty list on success: weak evidence yields low-confidence
  candidates whose `notes` say what extra evidence would help.
- If the photo contains no plant at all: a single candidate with
  `matchScore: 0`, `name: "Unknown"`, and `notes` explaining what was seen.
- `matchScore` is server-clamped to an integer in 0–100 and the array is
  sorted best-first.
- `disambiguation` is the single most useful extra photo or detail that would
  raise confidence (e.g. "photograph the underside of a leaf"), or `null` when
  the model is already confident. Render it as a call-to-action; it is kept out
  of `notes` precisely so it can be a button.

### Example

```bash
curl -X POST "https://<api-host>/plants/v2/ai/identify" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "textNote": "Large glossy leaves with natural holes, indoor pot",
    "areaName": "Living room",
    "conditions": {
      "setting": "indoor",
      "indoor": { "humidity": { "level": "average" } }
    },
    "locale": "en"
  }'
```

---

## 7. F2 — Suggest plants for an area · `POST /v2/ai/suggest`

"Want" mode: recommend plants that would thrive in an area and match the
user's wishes. Same response shape as F1 — here `matchScore` means
**suitability for the area** (0–100), not identification confidence, and
`disambiguation` is always `null`.

### Request body

```jsonc
{
  "photoBase64": "<base64>",      // optional — a photo of the AREA
  "mediaType": "image/jpeg",      // required iff photoBase64 present
  "areaName": "string",           // optional
  "areaDescription": "string",    // optional
  "existingPlants": ["string"],   // optional — plant names already in the area
  "textNote": "string",           // optional — the user's wishes (free text)
  "voiceTranscript": "string",    // optional
  "conditions": LocalConditions,  // optional — the house/garden in general (§4)
  "placement": SuggestPlacement,  // optional — this specific spot (below)
  "constraints": SuggestConstraints, // optional — hard filters + preferences (below)
  "climateContext": "string",     // optional legacy free text
  "locale": "en"                  // optional
}
```

All fields optional (an empty body returns generic recommendations for a
typical home). `existingPlants`, when present, must be an array of strings.

### `placement` — micro-conditions of the exact spot

Layered on top of `conditions`; send only what differs from the general case.

```typescript
interface SuggestPlacement {
  // exactly one of the two, and it must match conditions.setting when that was sent
  indoor?: {
    windowDistance: "windowsill" | "within_1m" | "1_to_3m" | "over_3m";  // REQUIRED
    directSunHours: number;                                              // REQUIRED, 0-24
    windowDirection?: "N"|"NE"|"E"|"SE"|"S"|"SW"|"W"|"NW";
    humidityOverride?: { level: "dry"|"average"|"humid"; percent?: number };
  };
  outdoor?: {
    directSunHours: number;                                              // REQUIRED, 0-24
    sunDirection: "N"|"NE"|"E"|"SE"|"S"|"SW"|"W"|"NW";                   // REQUIRED
    windOverride?: "sheltered" | "normal" | "windy";
    temperatureOffset?: { direction: "warmer" | "colder"; approxC?: number }; // 0-30
  };
}
```

Sending both branches, neither branch, or the branch that contradicts
`conditions.setting` is a `400`. When `conditions` is omitted, the branch you
send defines the setting for the whole request (so an outdoor placement alone
still unlocks `winter`/`container`).

Spot data always **overrides** the general values: `humidityOverride` beats
house humidity, `windOverride` beats general wind exposure, and
`temperatureOffset` shifts the effective climate zone.

### `constraints` — hard filters and preferences

```typescript
interface SuggestConstraints {
  // HARD FILTERS — violators are removed from the response, not down-scored
  petSafeRequired?: boolean;              // excludes anything toxic to cats or dogs
  potOnly?: boolean;                      // excludes care.container.potSuitable === false
  mustSurviveWinterOutdoors?: boolean;    // excludes care.winter.survivesWinterOutdoors === false

  // PREFERENCES — shape matchScore only
  maxHeightCm?: number;
  effort?: "low" | "medium" | "any";
  purpose?: Array<"ornamental_foliage"|"flowering"|"edible"|"fragrant"|"screening">;
}
```

Hard filters are enforced **server-side after the model responds**, so they
hold even if the prompt is ignored. Two consequences for the client:

- `candidates` can contain **fewer than 5 items, or be empty**, when the
  constraints cannot be satisfied. Show an empty state, don't treat it as an
  error.
- A candidate whose `care` is `null` is never filtered out — absence of data is
  not proof of a violation. Re-check on screen if you surface a hard promise
  like "pet-safe".

The pot-only and winter filters can only apply outdoors, since `container` and
`winter` are `null` indoors.

### Response `200`

`{ "schemaVersion": 3, "candidates": PlantAISuggestion[] }` — up to 10
recommendations, best fit first. Care fields describe care **in the target
location** specifically. If the user's wishes conflict with the conditions, the
closest realistic options are returned with the compromise stated in `notes`.

### Example

```bash
curl -X POST "https://<api-host>/plants/v2/ai/suggest" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "areaName": "Front border",
    "textNote": "something colourful that the dog cannot poison itself on",
    "conditions": {
      "setting": "outdoor",
      "outdoor": {
        "climateZone": { "system": "USDA", "zone": "7b" },
        "windExposure": "windy"
      },
      "hemisphere": "northern"
    },
    "placement": {
      "outdoor": {
        "directSunHours": 6,
        "sunDirection": "SW",
        "windOverride": "sheltered",
        "temperatureOffset": { "direction": "warmer", "approxC": 2 }
      }
    },
    "constraints": {
      "petSafeRequired": true,
      "mustSurviveWinterOutdoors": true,
      "maxHeightCm": 150,
      "purpose": ["flowering"]
    },
    "locale": "en"
  }'
```

---

## 8. F3 — Generate a care plan · `POST /v2/ai/care-plan`

Turn one plant (+ its area + climate) into a ready-to-insert reminder
schedule.

### Request body

```jsonc
{
  "plant": { /* full plant object (JSON) */ },     // REQUIRED, non-null object
  "area": { /* area object */ },                   // optional (or null)
  "existingReminders": [ /* reminder objects */ ], // optional — used to avoid duplicates
  "conditions": LocalConditions,                   // optional — see §4
  "climateContext": "string",                      // optional legacy free text
  "locale": "en"                                   // optional
}
```

**Validation:** `plant` must be a non-null, non-array object (else 400).
`plant`/`area`/`existingReminders` are passed through to the model as-is, so
send whatever your local models hold — richer objects give better plans.

**Recommended:** when the user accepts a candidate from F1/F2, include that
candidate's `care` block inside the `plant` object. The prompt treats a
supplied `care.watering` as authoritative and encodes exactly that cadence
instead of falling back to species defaults, which keeps the reminder the user
just saw and the reminder they get identical.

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

An outdoor plant whose `care.winter` says it needs cover or indoor
overwintering also gets a `winter_maintenance` reminder in the right seasonal
window.

### Example

```bash
curl -X POST "https://<api-host>/plants/v2/ai/care-plan" \
  -H "Authorization: Bearer $JWT" \
  -H "Content-Type: application/json" \
  -d '{
    "plant": { "name": "Monstera", "species": "Monstera deliciosa",
               "watering": "user waters every 10 days" },
    "area": { "name": "Living room", "description": "bright, east-facing" },
    "conditions": { "setting": "indoor",
                    "indoor": { "humidity": { "level": "average" } } },
    "locale": "en"
  }'
```

---

## 9. Notes for the client integration

- **Model/provider** is a server-side concern (OpenAI models, configured per
  environment). The client contract above does not change when the model does.
- **Never parse the prose fields.** Everything actionable — reminders, icons,
  filters, warnings — comes from `care`. The prose fields exist for display and
  for pre-v3 clients.
- **Send `conditions` whenever you have it.** Without it the model cannot judge
  hardiness or humidity fit, and `care.winter` / `care.container` are always
  `null`. Collecting setting + humidity (indoor) or zone + wind (outdoor) once
  in onboarding covers most requests.
- The older `POST /v2/plants/:plantId/analyze` + `/analysis/decision` flow
  still exists but is **legacy**; new AI work should call `/v2/ai/*`.
- Pagination for F1/F2 candidate lists is not implemented; the full list is
  returned in one response. Slice client-side if needed.
- Responses are generated per request and not cached server-side; identical
  requests may yield different (equally valid) results.
