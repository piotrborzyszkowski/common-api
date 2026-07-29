# AI v3 — Prompt & Schema Design (identify / suggest with local conditions)

Status: **superseded by [`AI_V4_DESIGN.md`](./AI_V4_DESIGN.md)** — kept for history.
The shipped client contract is [`AI_API.md`](./AI_API.md) (now v4).

v3 shipped and worked, but three problems showed up in real use: near-duplicate
recommendations (three regional names for one succulent groundcover as three cards),
`matchScore` meaning two different things across identify and suggest, and
`heightRange` being prose so size could not be filtered. v4 fixes those with renames
rather than additions. What follows is the v3 rationale as written at the time.

This evolves the `/v2/ai/identify` and `/v2/ai/suggest` contracts
(`plants/src/llm/{types,schemas,prompts,validation}.ts`,
`plants/src/services/aiService.ts`) to make care data structured (reminder- and
icon-ready) and to feed real local conditions into the model. `/v2/ai/care-plan` gained the
same `conditions` input and a rule that structured care wins over species defaults.

See §8 for where the implementation deliberately departs from this design.

---

## 1. Design principles

1. **Structured over prose for anything the app acts on.** Watering cadence, sun category,
   pot size, hardiness — all enums/numbers. Prose stays only in human-facing `notes`-style
   fields. Icons are derived client-side from enums; the API never ships icon names.
2. **Strict-mode compatible.** OpenAI strict structured outputs (`strict: true`) require
   every property listed in `required` and `additionalProperties: false`. Optionality is
   therefore expressed as `type: ["<t>", "null"]`, never by omitting the key. Conditional
   sections (winter, container) are nullable objects with prompt rules + server-side
   validation of the conditionality.
3. **Additive where possible.** Existing string fields (`watering`, `light`, `soilType`…)
   are kept so current mobile builds keep working; structured siblings are added. A
   `schemaVersion` field lets clients feature-detect. Deprecate the strings in a later pass.
4. **Metric units everywhere** (cm, litres, °C). Client converts for display.
5. **Same conditions object for identify and suggest.** One `conditions` input shape,
   one prompt-builder, one validator.

---

## 2. Request: shared `conditions` object (identify + suggest)

```ts
interface LocalConditions {
  setting: 'indoor' | 'outdoor';

  /** Required when setting = 'indoor'. */
  indoor?: {
    /** House-wide humidity. Coarse level always; percent when the user has a hygrometer. */
    humidity: {
      level: 'dry' | 'average' | 'humid';   // dry <40%, average 40–60%, humid >60%
      percent?: number;                      // 0–100, optional refinement
    };
  };

  /** Required when setting = 'outdoor'. */
  outdoor?: {
    /** Structured so we can compare against per-species hardiness. */
    climateZone: {
      system: 'USDA' | 'RHS' | 'other';
      zone: string;                          // e.g. "7b", "H4"
    };
    /** Tri-state beats the boolean in the original ask: "sheltered" is a real signal. */
    windExposure: 'sheltered' | 'normal' | 'windy';
  };

  /** Optional; needed for seasonal phrasing. Server may derive from zone/locale. */
  hemisphere?: 'northern' | 'southern';
}
```

Server-side validation (reject 400 before calling the LLM):
- `setting=indoor` → `indoor` present, `outdoor` absent; and vice versa.
- `humidity.percent` ∈ [0, 100]; zone string non-empty, ≤ 8 chars.

`climateContext: string` (current free-text field) stays as an optional escape hatch and is
appended verbatim to the user message when present.

---

## 3. Response: per-candidate structured care block (identify + suggest)

Each candidate keeps the existing fields (`name`, `species`, `matchScore`, `notes`,
`difficulty`, plus the legacy strings) and adds a `care` object:

```ts
interface CandidateCare {
  watering: WateringSpec;
  sun: SunExposureSpec;
  soil: SoilSpec;
  humidity: HumiditySpec;          // matters indoors; harmless outdoors
  temperature: TemperatureSpec;    // enables frost warnings later
  toxicity: ToxicitySpec;          // safety — cheap to include, high value
  winter: WinterSpec | null;       // null iff conditions.setting = 'indoor'
  container: ContainerSpec | null; // null iff conditions.setting = 'indoor'
}
```

### 3.1 WateringSpec — reminder- and icon-ready

Deliberately shaped to convert 1:1 into the care-plan reminder model
(`EVERY_N_WEEKS` / `TIMES_PER_WEEK`) without a second LLM call:

```ts
interface WateringSpec {
  /** Coarse need — drives the water-drop icon (1/2/3 drops). */
  need: 'low' | 'moderate' | 'high';
  /** Growing-season cadence. Exactly one of the two encodings, mirroring reminders. */
  patternType: 'EVERY_N_DAYS' | 'TIMES_PER_WEEK';
  everyNDays: number | null;       // 1–60 when EVERY_N_DAYS; null otherwise
  timesPerWeek: number | null;     // 1–7  when TIMES_PER_WEEK; null otherwise
  /** Dormant/winter cadence as a multiplier on the interval; 1 = unchanged, 2 = half as often, 0 = stop watering. */
  winterFactor: number;            // 0–4
  amount: 'light' | 'moderate' | 'thorough';
  method: 'top' | 'bottom' | 'soak_and_dry' | 'keep_evenly_moist' | 'misting_only';
  /** Human check, localized: "let top 2–3 cm dry out first". */
  checkBeforeWatering: string;
}
```

Icon mapping is fixed client-side: `need` → drops, `sun.category` → sun glyph. No free text
is ever parsed for icons.

Server clamps after parsing (same philosophy as `clampCarePlanReminder`): `everyNDays`
1–60, `timesPerWeek` 1–7, `winterFactor` 0–4, and repairs the pattern/null pairing.

### 3.2 SunExposureSpec

```ts
interface SunExposureSpec {
  category: 'full_sun' | 'partial_sun' | 'bright_indirect' | 'partial_shade' | 'full_shade';
  minDirectHours: number;          // 0–12
  maxDirectHours: number | null;   // null = no upper bound
  toleratesMiddaySun: boolean;     // scorch risk flag for south windows / open beds
}
```

### 3.3 SoilSpec

```ts
interface SoilSpec {
  /** Acceptable media, best first. Enum keeps it filterable against AreaItem.soilType. */
  types: Array<'loam' | 'sandy' | 'clay' | 'chalky' | 'silty' | 'peat'
              | 'standard_potting_mix' | 'cactus_mix' | 'orchid_bark' | 'ericaceous'>;
  drainage: 'tolerates_wet' | 'moderate' | 'well_drained' | 'very_well_drained';
  phMin: number;                   // kept from v2
  phMax: number;
  phDescriptor: string;            // localized, kept from v2
  amendment: string | null;        // localized tip, e.g. "mix in 30% perlite"
}
```

### 3.4 HumiditySpec & TemperatureSpec

```ts
interface HumiditySpec {
  preferred: 'dry' | 'average' | 'humid';           // same scale as the input
  toleratesDryAir: boolean;
  boost: 'none' | 'occasional_misting' | 'pebble_tray' | 'humidifier' | null; // null outdoors
}

interface TemperatureSpec {
  idealMinC: number;
  idealMaxC: number;
  /** Absolute survival floor — powers future "bring it in tonight" pushes. */
  survivalMinC: number;
}
```

### 3.5 ToxicitySpec (new, not in the original ask)

```ts
interface ToxicitySpec {
  toxicToCats: boolean;
  toxicToDogs: boolean;
  toxicToHumans: boolean;          // ingestion/skin, kid-relevant
  notes: string | null;            // localized, only when a flag is true
}
```

### 3.6 WinterSpec — outdoor only

Encodes exactly the decision tree from the requirements:

```ts
interface WinterSpec {
  /** In the USER'S stated climate zone, not "somewhere". */
  survivesWinterOutdoors: boolean;
  /** Minimum zone in the user's stated system, e.g. "6a" / "H5"; null if unknown. */
  hardyToZone: string | null;
  /** Only when survives = true: does it need protection? */
  needsCover: boolean | null;
  coverMethod: 'mulch' | 'fleece_wrap' | 'move_to_sheltered_spot' | null; // when needsCover
  /** Only when survives = false: can it be overwintered in a building? */
  canOverwinterIndoors: boolean | null;
  overwintering: {
    minTempC: number;              // storage temperature window
    maxTempC: number;
    light: 'dark_ok' | 'bright' ;
    notes: string;                 // localized: watering during storage etc.
  } | null;                        // non-null iff canOverwinterIndoors = true
  /** Set true when the user's zone is within ±1 zone of hardyToZone — "protect to be safe". */
  borderline: boolean;
}
```

Consistency rules (validated server-side, repaired or retried once):
- `survivesWinterOutdoors=true` → `needsCover` non-null, `canOverwinterIndoors`/`overwintering` null.
- `survivesWinterOutdoors=false` → `needsCover`/`coverMethod` null, `canOverwinterIndoors` non-null.
- Whole object null iff request `setting=indoor`.

### 3.7 ContainerSpec — outdoor only

```ts
interface ContainerSpec {
  potSuitable: boolean;
  minPot: {
    diameterCm: number;            // 5–200
    depthCm: number;               // 5–200
    volumeL: number | null;        // convenience, when meaningful
  } | null;                        // non-null iff potSuitable
  frostProofPotNeeded: boolean | null;   // pots freeze through — relevant to winter answer
  notes: string | null;            // localized, e.g. "repot every 2 years"
}
```

### 3.8 Response envelope

```ts
interface CandidatesResponseV3 {
  schemaVersion: 3;
  candidates: PlantAISuggestionV3[];  // v2 fields + care: CandidateCare
}
```

Per candidate, on identify only, one addition to the v2 fields:

```ts
disambiguation: string | null;  // what photo/detail would raise confidence, null if confident
```

(Currently this advice is buried in `notes`; splitting it out lets the app render a
"take a close-up of the leaf" CTA.)

---

## 4. Request: suggest-specific `placement` object

Micro-conditions of the exact spot, layered on top of `conditions` (which describes the
house/garden in general). Only overrides are sent; absent = same as general.

```ts
interface IndoorPlacement {
  windowDistance: 'windowsill' | 'within_1m' | '1_to_3m' | 'over_3m';
  windowDirection?: 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW'; // extra, cheap & high-signal
  directSunHours: number;                    // 0–12, what the spot actually gets
  humidityOverride?: LocalConditions['indoor']['humidity'];  // e.g. bathroom vs rest of house
}

interface OutdoorPlacement {
  directSunHours: number;                    // 0–16
  sunDirection: 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';  // aspect the spot faces
  windOverride?: 'sheltered' | 'normal' | 'windy';
  /** Microclimate vs the stated zone: courtyard traps heat, frost pocket runs cold. */
  temperatureOffset?: {
    direction: 'warmer' | 'colder';
    approxC?: number;                        // 1–10 when the user can estimate
  };
}

interface SuggestPlacement {
  indoor?: IndoorPlacement;    // exactly one, matching conditions.setting
  outdoor?: OutdoorPlacement;
}
```

### Structured wishes (new, optional — free text still wins)

The current `textNote` free-text stays primary, but structured filters make matchScore
calibration and hard-filtering honest:

```ts
interface SuggestConstraints {
  maxHeightCm?: number;
  petSafeRequired?: boolean;
  effort?: 'low' | 'medium' | 'any';
  purpose?: Array<'ornamental_foliage' | 'flowering' | 'edible' | 'fragrant' | 'screening'>;
  mustSurviveWinterOutdoors?: boolean;   // outdoor: hard filter on WinterSpec
  potOnly?: boolean;                     // outdoor: balcony/terrace — hard filter on ContainerSpec
}
```

Prompt rule: constraints marked "Required" are hard filters (violators excluded, not
down-scored); everything else shapes `matchScore`.

---

## 5. Prompt design

Structure unchanged: static, cacheable system prompt; volatile data in the user message;
empty fields omitted (never "unknown"). New rules added to both system prompts:

### 5.1 Conditional-null contract (both prompts)

```
Conditional fields:
- Setting indoor → care.winter = null, care.container = null, humidity.boost may be set.
- Setting outdoor → care.winter and care.container REQUIRED (non-null); humidity.boost = null.
- winter: survives=true → fill needsCover(/coverMethod), null the overwinter fields.
          survives=false → null the cover fields, fill canOverwinterIndoors(+overwintering when true).
- container: potSuitable=false → minPot, frostProofPotNeeded = null.
Never emit a non-null block for the wrong setting.
```

### 5.2 Hardiness honesty (both prompts)

```
- Judge survivesWinterOutdoors against the USER'S zone, not generic hardiness. State
  hardyToZone in the user's zone system. Within ±1 zone of the limit → borderline=true and
  needsCover=true rather than a confident bare "yes".
- Unknown zone (indoor request or missing data) → do not guess winter behavior.
```

### 5.3 Watering encodability (both prompts)

```
- watering must be directly schedulable: pick EVERY_N_DAYS (1-60) or TIMES_PER_WEEK (1-7),
  set the other to null. Growing-season cadence; express dormancy via winterFactor
  (0 = stop, 2 = half as often). Adjust cadence for the stated humidity, wind (outdoor
  dries faster), and pot vs ground.
```

### 5.4 Suggest-specific additions

```
- placement overrides conditions for that spot (spot humidity beats house humidity;
  temperatureOffset shifts the effective zone; windOverride beats general windExposure).
- sunDirection + directSunHours define real light. N-facing 2h ≠ S-facing 2h — reason from
  aspect + hemisphere (S-facing is the sunny side only in the northern hemisphere).
- Hard filters: petSafeRequired excludes toxic candidates entirely; potOnly excludes
  potSuitable=false; mustSurviveWinterOutdoors excludes survives=false. Soft wishes shape
  matchScore. If hard filters leave <5 candidates, return fewer and say why in notes.
- windy spots: penalize tall/brittle/broad-leaved candidates outdoors; mention staking in notes.
```

### 5.5 User-message builders

`buildConditionsLines(conditions, placement?)` shared by both builders, emitting compact
lines only for present data, e.g.:

```
Setting: outdoor
Climate zone: USDA 7b (northern hemisphere)
Wind: windy
Spot: 6h direct sun, faces SW; microclimate ~2°C warmer than zone
Hard constraints: pet-safe required; pot only
```

### 5.6 JSON-schema notes (for the eventual implementation)

- One `CANDIDATES_V3_SCHEMA`: every property in `required`, `additionalProperties: false`,
  nullables as `type: ["…","null"]` — strict-mode valid, same style as today.
- Enums duplicated between schema and prompt rules on purpose: schema guarantees shape,
  prompt explains semantics.
- Post-parse server pass (extend `aiService`): clamp numeric ranges, enforce the
  winter/container conditionality vs `conditions.setting`, enforce hard filters
  (drop violating candidates). One repair-retry on inconsistency, then 502 as today.

---

## 6. Care-plan touchpoint (F3)

Not redesigned here, but once identify/suggest return `WateringSpec`, the client can pass
the chosen candidate's `care` block into `/v2/ai/care-plan` as part of the plant JSON. The
care-plan prompt already says user-provided care notes win; extend that to "structured
`care.watering` wins over species defaults."

---

## 7. Additional ideas (beyond the original ask)

Included in the design above: toxicity/pet-safety, temperature survival floor,
window direction indoors, structured constraints, `borderline` hardiness flag,
`disambiguation` field, `schemaVersion`, frost-proof-pot flag, humidity boost method.

Deliberately left out for now (noted for later):
- **Fertilizing spec** mirroring WateringSpec — natural next step, but care-plan already
  covers it; add when reminders are set up straight from identify.
- **Planting-window** (`MM-DD` range) for "plant it now?" nudges — needs hemisphere + zone,
  both of which the new conditions object provides, so it's cheap to add later.
- **Growth spec** (`{minCm, maxCm}` height/spread + growth rate enum) replacing the
  `heightRange` string — do together with the string-field deprecation pass.
- **Mature-size vs available-space check** in suggest (client sends spot dimensions).


## 8. Where the implementation departs from this design

Recorded so the reasoning is not lost; `AI_API.md` documents the shipped behavior.

1. **Deterministic repair instead of a repair-retry.** §5.6 proposed one retry on a
   conditional-consistency violation, then 502. Implemented as in-place repair with no
   second call: strict structured outputs already guarantee the *shape*, so only semantics
   can drift, and re-running an expensive (often vision) call over one bad sub-field is a
   poor trade in both cost and latency. Values that genuinely cannot be repaired are left
   `null` — "unknown" is a state the client renders, whereas a fabricated hardiness verdict
   could get a plant killed.
2. **`care` is nullable and all-or-nothing.** Rather than always-present with per-field
   defaults, a `care` block missing any sub-block becomes `null` wholesale. One null check
   for the client instead of eight, and the server never invents care data that would read
   as authoritative.
3. **`schemaVersion` is stamped server-side**, not requested from the model. A field the
   model cannot emit is a field it cannot get wrong.
4. **`borderline` forces `needsCover: true` in code**, not just in the prompt — it is a
   safety-relevant implication, so it is enforced rather than requested.
5. **The v2 `CANDIDATES_SCHEMA` and `normalizeCandidates` were deleted**, not kept
   alongside v3. Backward compatibility lives in the *response fields* (the prose fields
   are still present and populated), which is what pre-v3 clients actually read; keeping a
   parallel v2 code path would have been dead code.
6. **`directSunHours` accepts 0–24 on both branches** instead of 0–12 indoor / 0–16
   outdoor. A validator that rejects physically possible input is a bug waiting to happen.
7. **`maxHeightCm` stayed a preference, not a hard filter**, because the structured growth
   spec is still deferred (§7) — there is no numeric height to filter on.
