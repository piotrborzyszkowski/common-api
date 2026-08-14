# Plantera AI API — Client Contract

**Audience:** the mobile-app agent/engineer integrating the AI features.
**Status:** implemented in `plants-api`.
**Contract version:** **v4** — every response carries `"schemaVersion": 4`.

This document is self-contained. Rationale and rejected alternatives live in
[`AI_V4_DESIGN.md`](./AI_V4_DESIGN.md); connection, auth and registration live in
[`MOBILE_HANDOFF.md`](./MOBILE_HANDOFF.md).

| # | Function | Endpoint | Returns |
|---|---|---|---|
| F1 | `identify_plant` | `POST /v2/ai/identify` | lean candidate list, scored by **certainty** |
| F2 | `suggest_plants_for_area` | `POST /v2/ai/suggest` | lean candidate list, scored by **match** |
| F4 | `plant_profile` | `POST /v2/ai/plant-profile` | **full** care profile for one plant |
| F5 | `interpret_location` | `POST /v2/ai/interpret-location` | free text → structured `conditions` / `placement` |
| F3 | `generate_care_plan` | `POST /v2/ai/care-plan` | reminder schedule for one plant |
| F6 | `transcribe_audio` | `POST /v2/ai/transcribe` | a recorded voice note → editable text |

---

## 1. The two-phase shape (read this first)

v4 splits **list** from **detail**:

```
identify / suggest  →  lean candidates  →  user taps one  →  plant-profile  →  full care
                       (card + filters)                      (everything else)
```

The list endpoints return only what a card draws and what a filter needs. The
full care data — watering cadence, pruning, flowering, container sizing, common
problems — comes from `plant-profile`, called for the one plant the user chose.

Two reasons this matters to you:

1. **Don't expect `watering.everyNDays` in a list response.** The list carries
   `wateringNeed` (`low|moderate|high`) for the icon; the schedulable cadence is
   in the profile.
2. **Profiles are cacheable, list results are not.** A profile depends only on
   *(plant, setting, climate zone)* — not on the user — so caching it on device by
   `botanicalName + setting + zone` is both correct and a large saving against the
   shared daily quota. List results are per-request and should not be cached.

---

## 2. Base URL & routing

The public gateway serves plants under the `/plants` prefix, stripped before it
reaches the service:

```
https://<api-host>/plants/v2/ai/identify
https://<api-host>/plants/v2/ai/suggest
https://<api-host>/plants/v2/ai/plant-profile
https://<api-host>/plants/v2/ai/interpret-location
https://<api-host>/plants/v2/ai/care-plan
https://<api-host>/plants/v2/ai/transcribe
```

Talking to the service directly (local dev), drop the prefix:
`http://localhost:3002/v2/ai/identify`.

## 3. Auth

Every AI endpoint requires a **Cognito access token** (not the ID token):

```
Authorization: Bearer <cognito-access-jwt>
```

Missing/invalid → `401 { "error": "..." }`. See `MOBILE_HANDOFF.md` §2.

## 4. Global conventions

- **Content type:** `application/json` both ways.
- **Locale:** optional `locale`, a **BCP-47 tag** (`"en"`, `"pl"`, `"pt-BR"`,
  `"zh-Hans-CN"`), default `"en"`. Every user-visible string in the response —
  including inside nested care objects — is written in that language, even when
  the user's own input was in a different one.
  - **Never localised:** any enum value (they are fixed API tokens),
    `botanicalName`, `genus`, `family`, `cultivar`, `hardyToZone`, `regionName`.
  - **Localised:** `headline`, `summary`, `interpretation`, `assumptions`,
    `guidance`, `disambiguation`, all `notes`/`note` fields, `checkBeforeWatering`,
    `amendment`, `phDescriptor`, `commonProblems`, `companionNotes`, question text
    and option labels — **and `commonName`**, which is the name a gardener in that
    language would actually use. The original name the user typed will appear in
    `identity.alsoKnownAs`.
  - A malformed tag is a **`400`**, not a silent fallback: `locale` reaches the
    prompt, so it is validated rather than passed through.
  - One exception to full localisation is documented in §10 (the server's fallback
    refinement question).
- **Units:** metric. Centimetres, litres, °C. Convert for display.
- **Photos:** raw base64 in `photoBase64` (**no** `data:` prefix) plus `mediaType`
  from `image/jpeg|png|webp|gif`.
  - `photoBase64` max 10 MB (`400` above), request body max 15 MB (`413` above).
  - The photo must decode as an image; corrupt/truncated data gets
    `400 "Could not decode image: ..."` and **does not** consume quota.
  - **Server downsizes to 2048 px** on the long edge (aspect preserved, EXIF
    orientation applied, re-encoded to JPEG). You should still downsize on device
    — a 4032×3024 photo is ~10 MB against ~1.2 MB at 2048, and that difference is
    the user's upload time and mobile data.
- **Voice:** `identify` and `suggest` take a transcript, not audio
  (`voiceTranscript`). To turn a recording into that transcript, call
  **`POST /v2/ai/transcribe`** (§12) and let the user correct the result first.
- **Quota:** the five *reasoning* endpoints share one per-user **daily quota**
  counted in calls (default 20). `429` carries `used` and `limit`. Validation
  failures never consume quota.
  - **`/v2/ai/transcribe` is metered separately**, in **seconds of audio per day**
    (default 900 = 15 min). It does **not** consume the shared call quota, so
    dictating a description still costs the user exactly one AI check overall —
    the identify or suggest call it feeds. Keep the "Uses 1 AI check" copy as it
    is. Its `429` carries `used`/`limit` in seconds plus `"unit": "seconds"`.
- **Timeouts:** set the client HTTP timeout to **≥ 60 s** and show progress.

### Error envelope

Always `{ "error": "<message>" }` (429 adds `used`/`limit`):

| HTTP | Condition |
|---|---|
| 400 | Validation failure, or undecodable photo/audio. Message names the field: `constraints.effort must be one of: ...` |
| 401 | Missing/invalid JWT |
| 403 | Not entitled to the product (`requireEntitlement`) |
| 413 | Body over 15 MB |
| 422 | Model refused the request; on `/transcribe`, the engine rejected the audio |
| 429 | Daily quota exceeded (calls — or seconds, on `/transcribe`) |
| 502 | Upstream AI failure, including `"AI response was truncated"` |
| 500 | Unexpected server error |

Treat 422 as "try different input", 502 as retryable with backoff, 429 as "come
back tomorrow / upsell".

> **`outcome` is not an error.** An empty candidate list with
> `outcome: "uncertain"` or `"no_matches"` is a **200**. Render an empty state,
> not a failure.

---

## 5. Shared request objects

### 5.1 `conditions` — the house or garden in general

Optional on all endpoints, and the single biggest quality lever in the API.
Without it the model cannot judge hardiness, and outdoor-only response blocks
come back `null`. Collect it once in onboarding and attach it to every call.

**You do not have to build a form for this.** `POST /v2/ai/interpret-location`
(§10) turns "Kaszuby" or "sunny, windy, east-south slope" into this object.

```typescript
interface LocalConditions {
  setting: "indoor" | "outdoor";              // REQUIRED

  // REQUIRED iff setting === "indoor"; must be ABSENT otherwise
  indoor?: {
    humidity: {
      level: "dry" | "average" | "humid";     // dry <40%, average 40-60%, humid >60%
      percent?: number;                       // 0-100, only with a hygrometer
    };
    // Indoor temperature is artificial but not always warm: "unheated" covers a
    // conservatory, porch or garage, where winter cold matters despite being indoors.
    temperatureRegime?: "heated" | "cool" | "unheated";
  };

  // REQUIRED iff setting === "outdoor"; must be ABSENT otherwise
  outdoor?: {
    climateZone: {
      system: "USDA" | "RHS" | "other";
      zone: string;                           // "7b", "H4" — non-empty, max 8 chars
    };
    windExposure: "sheltered" | "normal" | "windy";
    // All optional — send what the user knows
    soilTexture?: "sandy" | "loam" | "clay" | "chalky" | "peaty";
    soilPh?: "acidic" | "neutral" | "alkaline" | "unknown";
    drainage?: "free_draining" | "average" | "slow" | "waterlogged";
    floodsSeasonally?: boolean;               // winter waterlogging ≠ permanent bog
    coastal?: boolean;                        // salt spray
    winterMinC?: number;                      // typical annual extreme minimum, °C
    summerMaxC?: number;                      // typical summer daytime maximum, °C
  };

  hemisphere?: "northern" | "southern";       // defaults to northern
  regionName?: string;                        // "Kaszuby, northern Poland"
}
```

**The branch is strictly validated:** sending `outdoor` with `setting: "indoor"`
(or vice versa) is a `400`, not a silent ignore — a mismatched branch almost
always means the client's state is confused.

Notes on the vocabulary:

- **`soilTexture` has five values, not six.** `silty` is deliberately excluded —
  consumers cannot reliably distinguish silt from loam, and it behaves like loam.
  Bagged potting mixes are a *different* field (`soil.pottingMix` in the profile),
  because an area has a texture and a pot has a mix.
- **`drainage` and moisture are separate axes.** "Moist but well-drained" is a
  normal requirement, which is only expressible with two fields.
- **`soilPh` accepts `"unknown"`** — most users have never tested. Send it rather
  than omitting the field if you asked and they didn't know.
- **`regionName` is worth more than the zone.** A named region carries rainfall
  pattern, humidity, season timing and local pests; a zone number carries one
  temperature. It is passed to every later call verbatim, so keep it when you
  have it.
- **`winterMinC` / `summerMaxC`** are an alternative route to hardiness for users
  who know their temperatures but not their USDA zone. USDA zones *are* average
  annual extreme minima, so the two are interconvertible and the interpret
  endpoint fills both.

The legacy free-text `climateContext` still works and is appended to the prompt
verbatim. Use `conditions` for anything the app can model.

### 5.2 `placement` — the exact spot (suggest, plant-profile)

Layered on top of `conditions`; send only what differs.

```typescript
interface SuggestPlacement {
  // exactly one branch, and it must match conditions.setting when that was sent
  indoor?: {
    windowDistance: "windowsill" | "within_1m" | "1_to_3m" | "over_3m";  // REQUIRED
    directSunHours: number;                                             // REQUIRED, 0-24
    windowDirection?: "N"|"NE"|"E"|"SE"|"S"|"SW"|"W"|"NW";
    humidityOverride?: { level: "dry"|"average"|"humid"; percent?: number };
    // Overrides the home's regime for this spot — an unheated conservatory or
    // porch inside an otherwise heated home.
    temperatureRegimeOverride?: "heated" | "cool" | "unheated";
  };
  outdoor?: {
    directSunHours: number;                                             // REQUIRED, 0-24
    sunDirection?: "N"|"NE"|"E"|"SE"|"S"|"SW"|"W"|"NW";                 // optional
    windOverride?: "sheltered" | "normal" | "windy";
    temperatureOffset?: { direction: "warmer"|"colder"; approxC?: number };  // 0-30
    availableWidthCm?: number;                                          // real space check
    availableHeightCm?: number;
  };
}
```

Both branches, neither branch, or a branch contradicting `conditions.setting` →
`400`. With no `conditions`, the branch you send **defines** the setting for the
whole request (so an outdoor placement alone still unlocks `hardiness`).

Spot data always overrides the general values: `humidityOverride` beats house
humidity, `windOverride` beats general exposure, `temperatureOffset` shifts the
effective zone.

#### What `sunDirection` and `windowDirection` actually mean

Both are **the direction the spot is open to** — the side the sun can reach it
from, once whatever stands behind it (house, wall, fence, hedge) is accounted
for. A terrace on the south side of a house is `S`; the same terrace moved to the
north side of the same house is `N`. That difference is the entire value of the
field.

Two readings to avoid, because both produce garbage:

- **"Which way are you looking?"** The user can turn around. A property of the
  person standing in the spot cannot describe the spot.
- **"Where is the sun?"** asked plainly. In the northern hemisphere the midday
  sun is due south from *every* spot, so this returns `S` for a permanently
  shaded north-side courtyard and tells the API nothing.

The obstruction is what makes the answer informative. A bed with tall trees close
in on its south side is **not** `S` — the trees take the midday sun, and the
answer is `E` or `W`, whichever flank has open sky (or the sunnier of the two if
both do). Send that with the lower `directSunHours` it implies; the server treats
the pair as consistent and will read `W` + 4 h as hot afternoon sun rather than as
a poor south aspect.

Copy that gets the right answer:

| | Question | Hint |
|---|---|---|
| Outdoor | *"Which side does the sun come in from?"* | *"The open side — if there's a house, wall or hedge, pick the direction facing away from it."* |
| Indoor | *"Which way does the window face?"* | none needed — a window has exactly one facing |

Framing it as openness also keeps hemisphere out of the client: `S` is the sunny
side only north of the equator, and the app should never have to fold
`conditions.hemisphere` into its question text. The server reasons from aspect
**and** hemisphere on every call.

What the server does with each value, northern hemisphere (mirrored for the
southern) — worth knowing, because it is why the field is worth asking for at all:

| Aspect | How it is read |
|---|---|
| `S` | strong midday sun, scorch risk, dries fastest |
| `E` | gentle morning sun, cool afternoons — the kindest aspect, and where thin-leaved and shade-preferring plants go |
| `W` | afternoon and evening sun on already-warm foliage: more scorch risk than `E` at the same hours |
| `N` | weak low sun early and late only — treated as shade even at 3–4 h |

`sunDirection` is optional because plenty of users don't know their aspect and
`directSunHours` already carries most of the signal — but send it when you have
it, since N-facing 2 h is not S-facing 2 h: the north spot's two hours are weak
early and late sun, the south spot's include fierce midday sun. If the question
is at all awkward to answer, drop it rather than guessing — a wrong aspect is
worse than a missing one, because the server trusts what it is given.

### 5.3 `constraints` — hard filters and preferences (suggest)

```typescript
interface SuggestConstraints {
  // HARD FILTERS — violators are removed from the response, server-side
  petSafeRequired?: boolean;             // excludes toxic to cats or dogs
  childSafeRequired?: boolean;           // excludes toxic to humans OR thorny
  potOnly?: boolean;                     // excludes potSuitable === false
  mustSurviveWinterOutdoors?: boolean;   // excludes hardiness.survivesWinterOutdoors === false
  evergreenRequired?: boolean;           // excludes foliageRetention === "deciduous"
  excludeRunners?: boolean;              // excludes spreadHabit === "runner" (mint, bamboo)
  maxHeightCm?: number;
  maxSpreadCm?: number;

  // PREFERENCES — shape the match score only
  effort?: "low" | "medium" | "any";
  purpose?: Array<"ornamental_foliage"|"flowering"|"edible"|"fragrant"|"screening"|"ground_cover">;
  preferredPlantTypes?: PlantType[];
}
```

Hard filters are enforced **after** the model responds, so they hold even if the
prompt is ignored. Three consequences:

1. `candidates` may be **shorter than 5, or empty** → `outcome: "no_matches"` with
   `guidance` naming the blocking requirement. Not an error.
2. **Size filters use the range minimum.** A plant whose *smallest* mature height
   already exceeds `maxHeightCm` is excluded; one whose range merely straddles the
   limit is kept, because it may be prunable. `spreadIndefinite: true` always
   violates `maxSpreadCm` — unbounded spread cannot satisfy a cap.
3. **An unknown value never causes a drop.** `hardiness: null` means *unknown*,
   which cannot prove a violation, so such a candidate survives
   `mustSurviveWinterOutdoors`. If you promise "winter-hardy" on screen, check
   for non-null yourself.

---

## 6. Shared response objects

### 6.1 `identity` — and why duplicates disappear

```typescript
interface PlantIdentity {
  commonName: string;        // primary display name, sentence case
  alsoKnownAs: string[];     // regional/alternative names for the SAME plant, sentence case
  botanicalName: string;     // binomial, "Lavandula angustifolia"
  genus: string;             // "Lavandula"
  family: string;            // "Lamiaceae"
  cultivar: string | null;   // "'Hidcote'"
}
```

`commonName` and `alsoKnownAs` are guaranteed **sentence case** ("English lavender", not "english lavender") — the server capitalizes the first letter regardless of what the model returned, so you never need to case-fix a display name yourself.

This exists because near-duplicates are otherwise undetectable. A real v3 result
returned *"Ice plant"*, *"Trailing ice plant"* and *"Pigface / noon flower"* as
three recommendations — one choice to a gardener, spread across three genera
(`Carpobrotus`, `Delosperma`, `Lampranthus`). Deduping on common name fails;
genus alone fails too.

The server therefore:

- **collapses same-species entries**, folding the loser's names into the winner's
  `alsoKnownAs` — so you render *"Ice plant (also: Pigface, Noon flower)"* as one
  card;
- on **suggest only**, caps results at **one per genus** and one per
  *family + growth form + stature* group, so the list can't be five variations on
  one theme;
- on **identify**, applies *no* genus cap — two species of one genus are genuinely
  different answers to "what is this?".

`alsoKnownAs` never repeats `commonName`. Worth surfacing in the UI: it's how a
user recognises a plant they know by a local name.

### 6.2 Scores — `certainty` vs `match`

Two different questions, so two different fields. **Exactly one is non-null**,
determined by the endpoint:

```typescript
// identify only — "how sure are you this IS my plant?"
certainty: { score: number; band: "very_high" | "high" | "medium" } | null;

// suggest only — "how well does this suit my spot?"
match: { score: number; band: "excellent" | "good" | "fair" } | null;
```

| | `certainty` (identify) | `match` (suggest) |
|---|---|---|
| `very_high` / `excellent` | 85–100 | 80–100 |
| `high` / `good` | 65–84 | 55–79 |
| `medium` / `fair` | 45–64 | 0–54 |

**Bands are derived server-side from the score**, never taken from the model, so
a label can never contradict its number. You may render either; they always agree.

**Nothing below `medium` certainty is ever returned.** Candidates scoring under 45
are dropped, and if that empties the list you get `outcome: "uncertain"` with
`guidance` — an honest "I need a clearer photo" instead of five wrong guesses.

### 6.3 Classification

```typescript
plantType: "tree" | "conifer" | "shrub" | "climber" | "perennial" | "bulb"
         | "grass" | "fern" | "succulent" | "cactus" | "herb" | "vegetable"
         | "fruit" | "aquatic";              // growth FORM
lifecycle: "annual" | "biennial" | "perennial";   // LIFESPAN
foliageRetention: "evergreen" | "semi_evergreen" | "deciduous";
growthRate: "slow" | "moderate" | "fast";         // speed only
spreadHabit: "clumping" | "spreading" | "runner"; // vigour — "runner" needs a barrier
```

`plantType` and `lifecycle` are independent on purpose: a vegetable may be annual
(lettuce) or perennial (asparagus). `growthRate` and `spreadHabit` are separate
because "fast" is desirable while "will take over the garden" is not.

**`lifecycle` is load-bearing:** `hardiness` is `null` for anything that is not a
perennial, because an annual dies at frost by design and "won't survive winter" is
not a warning about it.

### 6.4 `size`

```typescript
interface SizeSpec {
  matureHeightCm: { min: number; max: number };   // min <= max, always
  matureSpreadCm: { min: number; max: number };
  spreadIndefinite: boolean;      // no natural limit: creeping groundcovers, runners
  yearsToMature: number | null;
  supportRequired: boolean;       // climbers — height is whatever support you give
  plantingSpacingCm: number | null;   // how many to buy for a border
}
```

When `spreadIndefinite` is `true`, treat `matureSpreadCm.max` as "size after a few
years", not a lifetime cap — render "spreading indefinitely" rather than a number.
`yearsToMature` is what stops a user planting a 30 cm sapling that becomes a 15 m
tree.

### 6.5 `sun`

```typescript
interface SunSpec {
  outdoor: "full_sun" | "partial_sun" | "partial_shade" | "full_shade" | null;
  indoor: "bright_indirect" | "medium_light" | "low_light" | null;
  minDirectHours: number;          // 0-24 — always set
  maxDirectHours: number | null;   // null = no upper bound; always >= minDirectHours
  toleratesMiddaySun: boolean;     // false = scorches behind glass / in open beds
  note: string | null;             // "needs 6 h+ for good flowering"
}
```

Light is **two scales**, because `bright_indirect` is meaningless outdoors and
"full sun" behind glass isn't full sun. Exactly one of `outdoor`/`indoor` is
non-null, matching the request's setting. Outdoor bands are the nursery standard:
full sun 6 h+, partial sun 4–6 h, partial shade 2–4 h, full shade <2 h.

Drive icons from the enum; use `minDirectHours` for matching against a spot's
`directSunHours`, since hours-to-hours is precise where enum-to-enum is lossy.

### 6.6 `soil`

The list returns the summary; the profile returns the summary **plus** the rest.

```typescript
// list + profile
interface SoilSummary {
  texturesTolerated: SoilTexture[];   // all it accepts, best first — never empty
  drainageTolerated: Drainage[];
  phTolerated: Array<"acidic"|"neutral"|"alkaline">;
  phPreferred: "acidic" | "neutral" | "alkaline";   // always a member of phTolerated
}

// profile only, additionally
moisturePreferred: "dry" | "average" | "moist" | "wet";
waterloggingTolerance: "none" | "occasional" | "tolerant";  // "tolerant" = bog/marginal
phRange: { min: number; max: number } | null;               // display only
pottingMix: "standard" | "ericaceous" | "cactus_succulent" | "orchid_bark" | null;
amendment: string | null;                                   // "mix in 30% grit"
```

**pH is banded, not numeric,** because the actionable question is "will this
survive in my soil" and almost nobody has tested to a decimal. `phRange` is kept
as optional display detail.

`phTolerated === ["acidic"]` is the **ericaceous** case — rhododendron, azalea,
camellia, blueberry, heather. Those don't sulk in alkaline soil, they die of
lime-induced chlorosis, so it's worth a hard warning in the UI. Alkaline-preferring
plants are equally real (lilac, clematis, lavender, dianthus, most alpines), which
is why this is a three-value axis.

`texturesTolerated` shares its vocabulary with `AreaItem.soilType`, so you can
match candidates against the user's saved areas.

### 6.7 `safety`

```typescript
interface SafetySpec {
  toxicToCats: boolean;
  toxicToDogs: boolean;
  toxicToHumans: boolean;
  thorny: boolean;              // roses, berberis, cacti
  notes: string | null;         // non-null ONLY when some flag is true
}
```

Toxicity and physical hazards live together because "is this safe near my kids and
pets" is one question. The server clears `notes` on a harmless plant, so a non-null
`notes` is always a real warning worth showing.

### 6.8 `hardiness`

`null` unless the request said **outdoor** *and* `lifecycle === "perennial"`.

```typescript
// list
interface HardinessSummary {
  survivesWinterOutdoors: boolean;   // judged against the USER'S zone
  hardyToZone: string | null;        // in the user's zone system, "6a"
  borderline: boolean;               // within ~1 zone of the limit
}

// profile, additionally
needsCover: boolean | null;            // non-null iff survivesWinterOutdoors
coverMethod: "mulch" | "fleece_wrap" | "move_to_sheltered_spot" | null;
canOverwinterIndoors: boolean | null;  // non-null iff !survivesWinterOutdoors
overwintering: {                       // non-null iff canOverwinterIndoors
  minTempC: number;
  maxTempC: number;                    // always >= minTempC
  light: "dark_ok" | "bright";
  notes: string;
} | null;
```

The branches are **mutually exclusive and server-enforced**, so you can switch on
`survivesWinterOutdoors` with no defensive checks:

| `survivesWinterOutdoors` | Non-null | Null |
|---|---|---|
| `true` | `needsCover` (+ `coverMethod` when covering) | `canOverwinterIndoors`, `overwintering` |
| `false` | `canOverwinterIndoors` (+ `overwintering` when possible) | `needsCover`, `coverMethod` |

`borderline: true` always arrives with `needsCover: true` — render "hardy here,
but protect to be safe", never an unqualified yes.

**A `null` `hardiness` means *unknown*, never "not hardy."** The server refuses to
guess a hardiness verdict because a wrong one kills the plant. Show nothing.

---

## 7. F1 — Identify · `POST /v2/ai/identify`

### Request

```jsonc
{
  "photoBase64": "<base64>",      // optional, raw base64, no data: prefix
  "mediaType": "image/jpeg",      // required iff photoBase64 present
  "textNote": "string",           // optional
  "voiceTranscript": "string",    // optional
  "areaDescription": "string",    // optional
  "conditions": LocalConditions,  // optional — see §5.1
  "climateContext": "string",     // optional legacy free text
  "locale": "en"
}
```

At least one of `photoBase64`, `textNote`, `voiceTranscript` is required (else
`400`).

### Response `200`

```typescript
{
  schemaVersion: 4;
  outcome: "identified" | "uncertain" | "no_plant_detected";
  candidates: CandidateSummary[];   // 1-5 when "identified", [] otherwise
  guidance: string | null;          // what would help, when not identified
}
```

```typescript
interface CandidateSummary {
  identity: PlantIdentity;          // §6.1
  certainty: Certainty | null;      // non-null here
  match: null;                      // always null here
  headline: string;                 // one line: what it is + the deciding feature
  difficulty: "Easy" | "Moderate" | "Hard";
  plantType: PlantType;             // §6.3
  lifecycle: Lifecycle;
  foliageRetention: FoliageRetention;
  growthRate: GrowthRate;
  spreadHabit: SpreadHabit;
  size: SizeSpec;                   // §6.4
  sun: SunSpec;                     // §6.5
  soil: SoilSummary;                // §6.6
  wateringNeed: "low" | "moderate" | "high";
  safety: SafetySpec;               // §6.7
  hardiness: HardinessSummary | null;  // §6.8
  potSuitable: boolean;
  disambiguation: string | null;    // identify only
}
```

Outcomes:

| `outcome` | Meaning | UI |
|---|---|---|
| `identified` | ≥1 candidate at medium certainty or better | Show the list |
| `uncertain` | Nothing reached medium | Show `guidance`, offer retake |
| `no_plant_detected` | No plant in the image | Show `guidance` ("that looks like a mug") |

`disambiguation` is the single most useful extra photo or detail that would raise
certainty — *"a close-up of the flower head would separate these two"*. It's kept
out of `headline` precisely so you can render it as a button.

`outcome` is **re-derived server-side** after the certainty floor is applied, so it
can never disagree with the `candidates` you actually receive.

### Example

```bash
curl -X POST "https://<api-host>/plants/v2/ai/identify" \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{
    "textNote": "Aromatic grey-leaved shrub with purple flower spikes",
    "conditions": {
      "setting": "outdoor",
      "outdoor": { "climateZone": { "system": "USDA", "zone": "7b" },
                   "windExposure": "normal", "soilTexture": "chalky" }
    },
    "locale": "en"
  }'
```

---

## 8. F2 — Suggest · `POST /v2/ai/suggest`

### Request

```jsonc
{
  "photoBase64": "<base64>",         // optional — a photo of the AREA
  "mediaType": "image/jpeg",
  "areaDescription": "string",       // freeform — "front border, near the shed"
  "existingPlants": ["string"],      // avoid duplicating what's there
  "textNote": "string",              // the user's wishes, free text — NOT the spot
  "voiceTranscript": "string",       // the same wishes, spoken
  "conditions": LocalConditions,     // §5.1
  "placement": SuggestPlacement,     // §5.2
  "constraints": SuggestConstraints, // §5.3
  "climateContext": "string",
  "locale": "en"
}
```

All fields optional — an empty body returns generic recommendations for a typical
home.

**`textNote` / `voiceTranscript` are wishes, not place.** They reach the model as
"User wishes" — *what the user wants growing here* ("something colourful the dog
can't poison itself on"), and the two are interchangeable: typed and spoken input
are labelled identically, so a mic button and a text field can feed the same
field. Where the plant goes travels separately: `areaDescription` plus the
structured `conditions` / `placement` from the area the user already defined, and
the optional photo, which is of the area.

So **do not put a description of the spot in `textNote`.** Free text about the
place belongs in `POST /v2/ai/interpret-location` (§10), which converts it into
`conditions` / `placement`; send those. Spot text arriving as a wish competes with
the structured conditions it duplicates, and the prompt's conflict rule can turn
it into needless compromise language in `headline`. If your note field is labelled
"describe the spot", it is collecting the wrong thing — ask what the user *wants*
there instead.

### Response `200`

```typescript
{
  schemaVersion: 4;
  outcome: "ok" | "no_matches";
  candidates: CandidateSummary[];   // up to 8, best first; `match` set, `certainty` null
  guidance: string | null;          // why nothing matched
}
```

Same `CandidateSummary` as identify, with `match` non-null and both `certainty`
and `disambiguation` null. Sorted by `match.score` descending.

What the server enforces beyond the prompt: hard-constraint filtering (§5.3),
one-per-genus and one-per-functional-group diversity (§6.1), and `outcome`
derivation.

### Example

```bash
curl -X POST "https://<api-host>/plants/v2/ai/suggest" \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{
    "areaDescription": "Front border",
    "textNote": "something colourful the dog cannot poison itself on",
    "conditions": {
      "setting": "outdoor",
      "outdoor": {
        "climateZone": { "system": "USDA", "zone": "7b" },
        "windExposure": "windy", "soilTexture": "clay",
        "soilPh": "alkaline", "drainage": "slow", "floodsSeasonally": true
      },
      "hemisphere": "northern"
    },
    "placement": {
      "outdoor": {
        "directSunHours": 6, "sunDirection": "SW", "windOverride": "sheltered",
        "temperatureOffset": { "direction": "warmer", "approxC": 2 },
        "availableWidthCm": 200, "availableHeightCm": 180
      }
    },
    "constraints": {
      "petSafeRequired": true, "mustSurviveWinterOutdoors": true,
      "maxHeightCm": 150, "excludeRunners": true, "purpose": ["flowering"]
    },
    "locale": "en"
  }'
```

---

## 9. F4 — Plant profile · `POST /v2/ai/plant-profile`

Full care data for one plant in one location. Call it when the user taps a card or
presses "Add to plan".

### Request

```jsonc
{
  "botanicalName": "Lavandula angustifolia",  // strongly preferred — the cache key
  "commonName": "English lavender",           // accepted alone, but riskier
  "cultivar": "'Hidcote'",                    // optional
  "conditions": LocalConditions,              // optional — §5.1
  "placement": SuggestPlacement,              // optional — §5.2
  "climateContext": "string",
  "locale": "en"
}
```

At least one of `botanicalName` / `commonName` is required (`400` otherwise). Pass
`botanicalName` straight from the candidate's `identity`: a common name alone can
resolve to a different plant than the user picked.

### Response `200`

```typescript
{
  schemaVersion: 4;
  profile: {
    identity: PlantIdentity;
    summary: string;                  // 2-4 sentences, incl. the common mistake
    difficulty: "Easy" | "Moderate" | "Hard";
    plantType: PlantType;
    lifecycle: Lifecycle;
    foliageRetention: FoliageRetention;
    growthRate: GrowthRate;
    spreadHabit: SpreadHabit;
    size: SizeSpec;
    sun: SunSpec;
    soil: SoilSpec;                   // summary + full, §6.6
    watering: WateringSpec;           // below
    humidity: { preferred; toleratesDryAir; boost | null };
    temperature: { idealMinC; idealMaxC; survivalMinC };
    safety: SafetySpec;
    exposure: { windTolerance; saltTolerance };
    container: ContainerSpec;         // below
    hardiness: HardinessSpec | null;  // §6.8
    flowering: { seasons: Season[]; colors: string[]; fragrant: boolean } | null;
    pruning: { seasons: Season[]; note: string } | null;
    plantingSeasons: Season[];        // "plant in autumn" — feeds reminders
    edible: { parts: string[]; harvestSeasons: Season[] } | null;
    wildlifeValue: Array<"pollinators" | "birds" | "butterflies">;
    companionNotes: string | null;
    commonProblems: string[];         // 0-4, specific to this location
  }
}
```

`Season` is `"spring" | "summer" | "autumn" | "winter"` — hemisphere-neutral
names, so nothing needs shifting for southern-hemisphere users. Interpret them
against `conditions.hemisphere`.

Optional blocks are `null` rather than hollow: `flowering: null` means "not grown
for flowers", `edible: null` means "not edible", `pruning: null` means "needs
none".

### 9.1 `watering` — reminder-ready

```typescript
interface WateringSpec {
  need: "low" | "moderate" | "high";        // the drop icon
  patternType: "EVERY_N_DAYS" | "TIMES_PER_WEEK";
  everyNDays: number | null;                // integer 1-60, set iff EVERY_N_DAYS
  timesPerWeek: number | null;              // integer 1-7,  set iff TIMES_PER_WEEK
  winterFactor: number;                     // 0-4, multiplier on the INTERVAL
  amount: "light" | "moderate" | "thorough";
  method: "top" | "bottom" | "soak_and_dry" | "keep_evenly_moist" | "misting_only";
  checkBeforeWatering: string;              // "let the top 2-3 cm dry out first"
  establishmentWeeks: number | null;        // extra water while establishing
  rainfallSufficientWhenEstablished: boolean;
}
```

Three things to handle deliberately:

- **`winterFactor` multiplies the interval, not the frequency.** `1` unchanged,
  `2` half as often, **`0` = stop watering entirely** during dormancy. Treat `0` as
  *suspend the reminder*, not "every 0 days".
- **`establishmentWeeks`** is why a newly planted shrub needs a denser schedule
  for its first season. Schedule two phases, or at least warn.
- **`rainfallSufficientWhenEstablished: true`** means an established outdoor
  specimen needs no routine watering in this climate — true for many hardy shrubs
  and trees. Don't create a perpetual watering reminder for those.

**Server-side cadence guarantee (rely on this):** exactly one of
`everyNDays`/`timesPerWeek` is non-null and matches `patternType`, both are
integers in range, and `winterFactor` is within 0–4. The client's occurrence
generator can never receive a zero or negative step.

### 9.2 `container`

```typescript
interface ContainerSpec {
  potSuitable: boolean;
  minPot: { diameterCm: number; depthCm: number; volumeL: number | null } | null;
  frostProofPotNeeded: boolean | null;   // outdoor only — null indoors
  repotEveryYears: number | null;
  notes: string | null;
}
```

**Present indoors too** — every houseplant is in a pot, so pot sizing matters more
indoors, not less. Only `frostProofPotNeeded` is outdoor-specific: a plant can be
hardy in the ground yet die in a pot that freezes through.

`minPot` and `repotEveryYears` are `null` when `potSuitable` is `false`.

### Example

```bash
curl -X POST "https://<api-host>/plants/v2/ai/plant-profile" \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{
    "botanicalName": "Lavandula angustifolia",
    "conditions": {
      "setting": "outdoor",
      "outdoor": { "climateZone": { "system": "USDA", "zone": "7b" },
                   "windExposure": "windy", "soilTexture": "chalky" }
    },
    "locale": "en"
  }'
```

---

## 10. F5 — Interpret a location · `POST /v2/ai/interpret-location`

Turns a free-text description of a home, garden or spot into the structured
objects the other endpoints consume. This is how `conditions` gets collected
without asking the user to fill in a form — which is the onboarding nobody
completes.

It handles two layers, selected by `scope`:

| `scope` | Describes | Produces |
|---|---|---|
| `general` | the whole home or garden — *"Kaszuby"*, *"coastal California"* | `conditions` |
| `area` | one spot inside it, **as a difference** — *"shady, usually less wind than the rest"* | `placement` |

### Request

```jsonc
{
  "description": "Kaszuby, sunny south-facing slope",   // REQUIRED, max 2000 chars
  "scope": "general",                                   // REQUIRED: "general" | "area"
  "setting": "outdoor",                                 // optional hint; the model may override
  "generalConditions": LocalConditions,                 // optional, for scope "area": the baseline
  "answers": [                                          // optional: answers from a previous round
    { "questionId": "region", "answer": "Kaszuby, Poland" }
  ],
  "locale": "en"
}
```

`answers` echoes `questions[].id` from the previous response, so you never have to
splice text into `description` yourself. Max 6 entries, 500 chars each. The call
is **stateless** — always resend the original `description` alongside the answers.

### Response `200`

```typescript
{
  schemaVersion: 4;
  outcome: "resolved" | "needs_refinement";
  conditions: LocalConditions | null;     // §5.1 — populated for scope "general"
  placement: SuggestPlacement | null;     // §5.2 — populated for scope "area"
  setting: "indoor" | "outdoor";
  confidence: "high" | "medium" | "low";
  interpretation: string;                 // localized plain-language readback
  assumptions: string[];                  // localized; what was guessed, ≤6
  questions: RefinementQuestion[];        // empty when resolved; ≤3 otherwise
}

interface RefinementQuestion {
  id: string;                             // echo back as ConditionAnswer.questionId
  question: string;                       // in `locale` when localized is true
  why: string | null;                     // one-liner; render as a hint
  answerType: "text" | "single_choice" | "number";
  options: Array<{ value: string; label: string }>;   // ≥2 for single_choice, else empty
  targetField: string;                    // "conditions.outdoor.climateZone"
  localized: boolean;                     // false = English server fallback; substitute your own
}
```

**`outcome` is verified, not asserted.** The server runs the model's draft through
the *same validator* it applies to client-supplied `conditions`/`placement`. So:

- `outcome: "resolved"` ⟹ the non-null object **can be passed straight into
  identify / suggest / plant-profile** with no further checks.
- `outcome: "needs_refinement"` ⟹ the primary object is `null` and `questions` is
  non-empty. Ask, then call again with `answers`.

A useful corollary: if the result is already complete, any questions the model
tried to ask are **discarded**. The user is never asked something non-blocking.

### What it derives

| Input | Result |
|---|---|
| `"Kaszuby"` | `regionName: "Kaszuby, northern Poland"`, USDA 6b, `winterMinC: -18`, humid continental, `windExposure: "windy"` — `confidence: "high"` |
| `"winter min -5C, summer avg 20C, max 30C"` | USDA ~9a from the temperatures (zones *are* average annual extreme minima), `winterMinC: -5`, `summerMaxC: 30` — `confidence: "medium"`, because a bare number says nothing about rainfall or season length |
| `"sunny, windy, east-south slope"` | `windExposure: "windy"`, `sunDirection: "SE"`, `drainage: "free_draining"` (slopes shed water) — but **no climate zone**, so `needs_refinement` with one question asking for the region |
| `"shady, usually less wind than general"` (scope `area`) | `directSunHours: 2`, `windOverride: "sheltered"`. No aspect is invented and none is asked for |
| `"bed with tall trees right on the south side, open to the west"` (scope `area`) | `sunDirection: "W"` — the trees hold the midday sun, so the open flank is the aspect — with `directSunHours` lowered to match (~4) and the reasoning recorded in `assumptions` |

**Encourage a place name.** A region is worth more than temperatures: it carries
rainfall pattern, humidity, season timing and local pests. Prompting with *"a
region or nearest town is enough"* gets `confidence: "high"` in one round.

### Indoor locations

Indoors is genuinely different, and the endpoint enforces it:

- **No wind, no climate zone, no soil, no flooding, no coastal flag.** Indoor
  temperature is artificial, so the whole `outdoor` branch stays `null` even if
  the description mentions the region.
- **Sunlight still applies exactly as outdoors.** *"Bright south-facing
  windowsill"* is a real light measurement and is derived into
  `windowDistance`, `directSunHours` and `windowDirection`.
- **`temperatureRegime` is the indoor temperature signal** — `"unheated"` for a
  conservatory, porch or garage that can approach freezing, which matters to a
  plant despite being indoors.
- `regionName` and `hemisphere` are still kept indoors: they drive daylight length
  and season timing.
- A **balcony or terrace is outdoor**, despite being paved and pot-only — wind and
  frost reach it.

### How many location profiles should a client hold?

The API is stateless — it takes `conditions` and `placement` per call — so the
number of profiles is entirely the client's choice. The right mental model is
**N locations, each with N areas**:

```
Location  ("Home", "Allotment")        → LocalConditions
  └─ Area ("Front border", "Windowsill") → SuggestPlacement
```

**Two profiles (one indoor, one outdoor) covers the common case** — a house with a
garden — and is a perfectly good v1. It stops being enough when:

| Case | Why two isn't enough |
|---|---|
| Allotment or second home | Different zone, soil and exposure — a different `LocalConditions` entirely |
| Unheated conservatory *inside* a heated home | Same `setting`, different `temperatureRegime`. Express as an **area** with `temperatureRegimeOverride` (below), or as its own location |
| Moving house | Conditions change wholesale; a replaceable profile beats an edit-in-place |

So: **model it as a list from the start, even if the UI only ever shows two.**
Retrofitting one-profile-per-setting into a list later means migrating stored user
data; starting with a list and rendering two costs nothing.

Note that an **area's setting may legitimately differ from its location's** — a
windowsill inside a house whose general profile is the garden. If you hold exactly
two profiles, key them by `setting` and pick the one matching the area.

**Not currently modelled: greenhouses and polytunnels.** They are neither cleanly
`indoor` (they have full sunlight and real seasons) nor `outdoor` (no wind, frost
moderated by roughly one zone). Today the closest fit is `indoor` with
`temperatureRegime: "unheated"`, which gets light and cold approximately right but
loses hardiness reasoning. Raise it if it matters to your users — it needs a
schema decision, not a workaround.

### Refinement, and localisation of question text

Questions are deliberately scarce — only for a **required** field that could not
be derived, one where possible, three maximum, and never for anything optional
(soil, pH, drainage, aspect, space). If a required value is merely uncertain, the
model assumes and records it in `assumptions` instead of asking.

Required per scope and setting:

| scope | setting | must be derivable |
|---|---|---|
| `general` | outdoor | climate zone (or region/temperatures yielding one), wind exposure |
| `general` | indoor | humidity level |
| `area` | outdoor | direct sun hours |
| `area` | indoor | window distance, direct sun hours |

`question`, `why` and `options[].label` come back in your `locale` — and
**`localized: true`** says so explicitly.

**One exception:** if the model returns no question for an incomplete result, the
server synthesizes a fallback so the flow can't dead-end, and that text is English
regardless of `locale`. Such a question carries **`localized: false`**. Multi-locale
clients should branch on that flag and substitute their own copy keyed on
`targetField` — which is exactly what the field is for. In practice this is rare;
the prompt always asks.

### Suggested flow

1. Onboarding: one text field, *"Describe your garden — a region name is enough"*
   → `scope: "general"`.
2. `needs_refinement` → render `questions` (one screen), then call again with
   `answers` **and** the original `description`.
3. `resolved` → show `interpretation` and `assumptions` for confirmation. **Let
   the user correct it** — an inferred climate zone drives hardiness advice.
4. Persist `conditions` and attach it to every later AI call.
5. Per area: same field, `scope: "area"`, passing the saved `conditions` as
   `generalConditions`. Persist the returned `placement` against that area.

### Example

```bash
curl -X POST "https://<api-host>/plants/v2/ai/interpret-location" \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{
    "description": "kaszuby, dziki ogród na skarpie",
    "scope": "general",
    "locale": "pl"
  }'
```

Then, for one bed inside it:

```bash
curl -X POST "https://<api-host>/plants/v2/ai/interpret-location" \
  -H "Authorization: Bearer $JWT" -H "Content-Type: application/json" \
  -d '{
    "description": "shady corner behind the shed, less wind than the rest",
    "scope": "area",
    "generalConditions": { "setting": "outdoor", "regionName": "Kaszuby, northern Poland",
                           "outdoor": { "climateZone": { "system": "USDA", "zone": "6b" },
                                        "windExposure": "windy" } },
    "locale": "en"
  }'
```

---

## 11. F3 — Care plan · `POST /v2/ai/care-plan`

Turns one plant into a ready-to-insert reminder schedule.

### Request

```jsonc
{
  "plant": { /* plant object — include the v4 profile! */ },  // REQUIRED, non-null object
  "area": { /* area object */ },                              // optional or null
  "existingReminders": [ /* reminders */ ],                   // optional, avoids duplicates
  "conditions": LocalConditions,                              // optional
  "climateContext": "string",
  "locale": "en"
}
```

**Pass the profile inside `plant`.** The prompt treats a supplied `watering` block
as authoritative and encodes exactly that cadence instead of species defaults, and
it reads `pruning.seasons`, `establishmentWeeks`,
`rainfallSufficientWhenEstablished` and `hardiness` to place the right reminders in
the right windows. Without it you get generic advice and the reminder the user was
shown may not match the reminder they get.

### Response `200`

```typescript
{
  plan_summary: string;             // 2-4 sentences, show before the user accepts
  reminders: CarePlanReminder[];    // 2-6
}

interface CarePlanReminder {
  category: "pruning" | "fertilizing" | "watering" | "winter_maintenance" | "other";
  short_name: string;               // imperative, <= 30 chars
  description: string;
  pattern_type: "EVERY_N_WEEKS" | "TIMES_PER_WEEK";
  every_n_weeks: number | null;     // set iff EVERY_N_WEEKS; integer >= 1
  times_per_week: number | null;    // set iff TIMES_PER_WEEK; integer 1-7
  start_month_day: string;          // "MM-DD"
  end_month_day: string;            // "MM-DD", may wrap year-end (11-01..02-28)
  time_of_day: string;              // "HH:MM" 24h, default "09:00"
}
```

Maps 1:1 onto the app's `CreateReminderInput` (you inject `plant_id`/`plant_name`).

**Cadence guarantee:** clamped exactly as §9.1 — `every_n_weeks >= 1`,
`times_per_week` in 1–7, both integers, the unused field `null`, `time_of_day`
always valid `"HH:MM"`. Note this response has **no `schemaVersion`**; it was
unchanged in v4.

---

## 12. F6 — Transcribe a voice note · `POST /v2/ai/transcribe`

Audio in, the user's words out. The transcript goes into the description field
the user is already editing — they see it and can fix it **before** it is spent
on an identify or suggest call.

**Two stages, and only the second is a language model.** No chat model accepts
audio, so this is a dedicated speech-to-text pass followed by a text-only rewrite
that repairs mis-heard botanical names ("monster a delicious" → "Monstera
deliciosa"). The rewrite may only *edit* — it is constrained, prompted and
post-checked so it cannot introduce words the user did not say, and an output
that grew beyond a plausible repair is discarded in favour of the verbatim text.
That is why you get both strings back.

### Request

```jsonc
{
  "audioBase64": "<raw base64, no data: prefix>",  // REQUIRED
  "mediaType": "audio/mp4",                        // REQUIRED, whitelist below
  "durationSeconds": 12.4,                         // optional hint; verified server-side
  "locale": "pl",                                  // optional, default "en"
  "purpose": "want"                                // optional: "have" | "want"
}
```

| Field | Required | Notes |
|---|---|---|
| `audioBase64` | yes | Raw base64, no `data:` prefix — same convention as `photoBase64`. Max **4 MB** of base64 (`400` above); a 60 s clip at 128 kbps is ~1.3 MB. |
| `mediaType` | yes | Whitelist below. Anything else is a `400`; the bytes are never sniffed to guess. |
| `durationSeconds` | no | A hint only. The real length is read out of the container (MP4 `mvhd`, WebM `Segment.Info.Duration`) because it is what gets billed. Sending a smaller number does not buy cheaper transcription; sending a larger one does not cost more. |
| `locale` | no | Default `"en"`. Mapped to the recogniser's language (`"pl-PL"` → `pl`); a tag with no 2-letter language falls back to **auto-detect** rather than to English. Governs `guidance` — never the transcript, which comes back in the language it was spoken in. |
| `purpose` | no | `"have"` = describing a plant they own (expect a name); `"want"` = describing a spot and a wish (expect requirements). A hint for stage 2 only. |

#### Accepted media types

| Platform | Container / codec | `mediaType` |
|---|---|---|
| iOS, Android | MPEG-4 / AAC-LC | `audio/mp4` (aliases: `audio/m4a`, `audio/x-m4a`) |
| Web | WebM / Opus | `audio/webm` |

#### Duration cap

**60 s**, rejected with `400` above that, measured from the file rather than from
`durationSeconds`. The field is one sentence about a plant or a spot; the cap
keeps cost and latency bounded and is well inside the 15 MB body limit.

### Response `200`

```typescript
{
  schemaVersion: 4;
  outcome: "transcribed" | "no_speech_detected" | "unintelligible";
  transcript: string | null;      // cleaned; put this in the editable field
  rawTranscript: string | null;   // verbatim recogniser output, before the rewrite
  confidence: { score: number; band: "low" | "medium" | "high" } | null;
  guidance: string | null;        // localized; non-null unless "transcribed"
  durationSeconds: number;        // measured length — what was charged
}
```

| `outcome` | Meaning | `transcript` | `guidance` |
|---|---|---|---|
| `transcribed` | Speech recognised. | populated | `null` |
| `no_speech_detected` | Silence, or the mic caught nothing. | `null` | populated |
| `unintelligible` | There was audio but nothing usable came out of it. | `null` | populated |

**An empty result is a `200`, not an error** — the same pattern as `/v2/ai/identify`.
Render `guidance` inline and **leave the field untouched**, so nothing the user
already typed is lost.

- **Show `transcript`, keep `rawTranscript`.** The verbatim text is there so a
  disagreement between the two stages is debuggable instead of invisible. If they
  differ wildly, that is worth reporting.
- **`confidence` mirrors the `certainty` shape** (§6.2) so a shaky transcript can
  reuse the warning UI you already have. It is `null` when the engine reported no
  usable score — treat that as "no opinion", not as low confidence.
- **`durationSeconds` is the measured length**, which may differ from what you
  sent. It is the number charged against the daily allowance.

### Quota — separate, and counted in seconds

Transcription does **not** consume the shared 20-calls-a-day AI quota. It has its
own allowance of **900 seconds (15 minutes) of audio per user per day**.

The reasoning: transcription is a *precursor* to an identify or suggest call that
already costs one unit. If dictating also cost a unit, one user action would cost
two, and "Uses 1 AI check" in the capture UI would have to become "Uses 2" —
which prices voice input as a luxury and pushes people back to the keyboard.
**Leave the copy as it is.**

```jsonc
// 429
{ "error": "Daily voice transcription limit exceeded", "used": 900, "limit": 900, "unit": "seconds" }
```

At 15 minutes that is roughly 45 dictated descriptions a day — far beyond normal
use, while still bounding a runaway client. Nothing that fails validation is
charged, and seconds are refunded if the recogniser itself fails (`502`).

### Errors

| Status | When |
|---|---|
| 400 | Missing/undecodable `audioBase64`, unsupported `mediaType`, oversized payload, or a clip over the 60 s cap |
| 401 | Missing/invalid token |
| 403 | Not entitled |
| 413 | Body over 15 MB |
| 422 | The recogniser rejected the audio |
| 429 | Daily transcription allowance spent (`used`/`limit` in seconds) |
| 502 | Upstream failure — retryable; the seconds are given back |

A failure of the *rewrite* stage is not an error: the verbatim transcript is
returned with `outcome: "transcribed"`, because the user's own words are always a
better answer than a failed request.

### Where the transcript goes

**Do not add a field for it.** `voiceTranscript` already exists on
`/v2/ai/identify` (§7) and `/v2/ai/suggest` (§8). Send the corrected text there
instead of splicing it into `textNote` — nothing downstream needs to change.

### The audio is not kept

The recording exists in memory for the length of the request and is dropped when
the response is written. It is never stored, logged or used for training —
consistent with `voiceNoteUris` staying on-device (`docs/SYNC_PLAN.md`). Logs
carry the character count of the transcript, never the transcript itself.

---

## 13. Recommended client flows

**Onboarding (do this first)**

1. One text field → `POST /v2/ai/interpret-location`, `scope: "general"`.
2. Answer any `questions`, confirm the `interpretation`, persist `conditions`.
3. Attach that `conditions` to every AI call from then on.

**Dictating a description**

1. User taps the mic; on stop, `POST /v2/ai/transcribe` with the recording.
2. `outcome !== "transcribed"` → show `guidance`, leave the field alone. Stop.
3. Otherwise put `transcript` in the editable description field. The user corrects
   it — a wrong plant name caught here never reaches an identify call.
4. Send the final text as `voiceTranscript` on identify/suggest. It costs one AI
   check in total: the transcription was free of the shared quota.

**Identify → save**

1. `POST /v2/ai/identify` with photo + `conditions` (from onboarding).
2. `outcome !== "identified"` → show `guidance`, offer retake. Stop.
3. User picks a candidate → `POST /v2/ai/plant-profile` with its
   `identity.botanicalName` (+ `cultivar`) and the same `conditions`.
4. Cache the profile by `botanicalName + setting + zone`.
5. `POST /v2/ai/care-plan` with the profile inside `plant`.

**Suggest → add**

1. `POST /v2/ai/suggest` with `conditions` + `placement` + `constraints`.
2. `outcome === "no_matches"` → show `guidance` and offer to relax a constraint.
3. Render cards from the lean candidates — no profile call needed for the list.
4. Profile + care-plan only for the one the user commits to.

**Icons and badges** — derive from enums only, never from prose:

| UI element | Field |
|---|---|
| Water drops (1/2/3) | `wateringNeed` / `watering.need` |
| Sun glyph | `sun.outdoor` or `sun.indoor` |
| Size line | `size.matureHeightCm` + `matureSpreadCm` (+ `spreadIndefinite`) |
| Pet-safe badge | `safety.toxicToCats` / `toxicToDogs` |
| Thorn warning | `safety.thorny` |
| Hardiness badge | `hardiness.survivesWinterOutdoors` + `borderline` |
| Evergreen chip | `foliageRetention` |
| Score chip | `certainty.band` or `match.band` |

**Linking to the species catalog:** AI results carry `identity.botanicalName`, not
a catalog `speciesId`, but `POST /v2/plants` validates `speciesId` against the
catalog and `400`s on an unknown one. Either create the plant without `speciesId`
or resolve it first via `GET /v2/species?search=<botanicalName>` — and accept that
the model's species may not be in your catalog at all.

---

## 14. Migrating from v3

Breaking, and deliberately so — these are semantic renames that cannot be done
additively:

| v3 | v4 |
|---|---|
| `matchScore: number` (both endpoints) | `certainty` (identify) / `match` (suggest), one non-null |
| flat `name`, `species` | `identity.{commonName, botanicalName, genus, family, cultivar, alsoKnownAs}` |
| `heightRange: string` | `size.matureHeightCm` / `matureSpreadCm` as numeric ranges |
| `soilType: string`, `phMin`/`phMax` | `soil.texturesTolerated`, `soil.phTolerated`/`phPreferred` |
| `light: string`, `watering: string` | `sun` (enums + hours), `wateringNeed` / `watering` |
| `care.winter` | `hardiness`, additionally gated on `lifecycle` |
| `care.container` (outdoor only) | `container` (always present) |
| `care.toxicity` | `safety` (+ `thorny`) |
| `candidates` only | `outcome` + `candidates` + `guidance` |
| full care in the list | lean list + `plant-profile` |
| all v2 prose fields | **removed** |
| conditions collected by form only | `POST /v2/ai/interpret-location` derives them from free text |
| `placement.sunDirection` required | optional |

Notable behaviour changes:

- **The prose fields are gone.** v3 kept `watering`/`light`/`soilType` strings for
  compatibility; v4 removes them. Everything is structured, and `headline` /
  `summary` are the only free text.
- **Lists no longer contain full care data** — see §1.
- **`maxHeightCm` is now a real hard filter**, because size is numeric. In v3 it
  could only nudge the score.
- **Low-certainty results are suppressed** rather than returned with
  `matchScore: 0` and `name: "Unknown"`.

`schemaVersion` tells you which contract you're on. New fields will continue to be
added as nullable and additive; ignore unknown keys when decoding.
