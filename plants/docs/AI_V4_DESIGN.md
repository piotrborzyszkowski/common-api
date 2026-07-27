# AI v4 — Design Rationale

Status: **implemented**. The client contract is [`AI_API.md`](./AI_API.md) — read
that to integrate. This document records *why* the schema looks the way it does,
what was rejected, and what was deliberately deferred. Supersedes
[`AI_V3_DESIGN.md`](./AI_V3_DESIGN.md).

---

## 1. What problem v4 solves

v3 made care data structured, which worked. Three things then went wrong in real
use:

1. **Near-duplicate recommendations.** A single suggest call returned *"Ice
   plant"*, *"Trailing ice plant"* and *"Pigface / noon flower"* as three separate
   cards. One choice to a gardener, three slots burned. They span three genera
   (`Carpobrotus`, `Delosperma`, `Lampranthus`), so nothing short of family plus
   growth form can detect it.
2. **`matchScore` meant two different things.** Shared between identify
   ("confidence this IS your plant") and suggest ("suitability for your spot"),
   with one label vocabulary — and "OK" reads as a shrug when it should read
   "medium confidence".
3. **`heightRange` was prose.** So `constraints.maxHeightCm` could not be enforced,
   and no size filtering or sorting was possible at all.

Fixing those needed renames, not additions — hence a major version.

---

## 2. Decisions

### 2.1 Two-phase: lean list + detail call

**The forcing constraint is the output-token budget.** `PLANTS_AI_MAX_OUTPUT_TOKENS`
is 8000. A full v4 care profile is ~90 leaf values; ten of them is ~900 values,
comfortably past the ceiling. Under strict structured outputs a truncated response
is not a partial answer — it is invalid JSON and a hard failure. (The service now
detects `finish_reason === 'length'` and raises
`"AI response was truncated"` explicitly, because a generic parse error would send
someone hunting the wrong bug.)

Secondary but real: filling 90 fields per plant spends model attention on
paperwork rather than on *choosing the right plants*.

So the list carries only what a card draws or a filter needs, and
`POST /v2/ai/plant-profile` returns everything for the one plant the user picked.

The payoff beyond cost: **a profile is user-independent.** It depends on
*(plant, setting, zone)*, so it can be cached — on device now, server-side later —
whereas a suggest result is inherently per-request. That turns the most expensive
data in the product into a cache hit.

**Rejected:** one endpoint with a `detail: boolean` flag. It keeps the token
problem (callers would always pass `true`) and gives up the clean cache key.

### 2.2 Bands derived from scores, not reported

The model emits `score`; the server computes `band`. A model asked for both will
occasionally return `score: 20, band: "excellent"`, and a client that renders the
band then shows a confident label on a bad match. Deriving it makes the
contradiction unrepresentable.

Same reasoning as keeping `schemaVersion` and the final `outcome` out of the
model's schema: **a field the model cannot emit is a field it cannot get wrong.**

### 2.3 A certainty floor, and `outcome` as a first-class state

v3 encoded "no idea" as `matchScore: 0, name: "Unknown"` — a sentinel every client
had to special-case. v4 drops anything below 45 certainty and returns
`outcome: "uncertain"` with `guidance`.

This required making `outcome` a real field rather than inferring emptiness,
because "no plant in the photo" and "a plant I can't name" need different UI. And
`outcome` is **re-derived after filtering**, so it can never disagree with the
candidate list actually sent.

Asking the model to suppress weak guesses *without* an escape hatch would have
been worse: it would inflate scores to clear the floor. Giving it `uncertain` as a
legitimate answer removes that pressure.

### 2.4 Duplicate collapsing in three layers

- **Prompt:** "never return one plant twice under different common names"; fold
  regional names into `alsoKnownAs`; vary genus *and* form *and* stature.
- **Schema:** `genus` and `family` exist so duplication is *detectable* at all.
- **Server:** dedupe by normalised binomial (cultivars and varieties collapsed),
  then on suggest cap at one per genus and one per *family + form + stature*
  bucket.

The functional-group key needs all three parts. Family alone is too aggressive —
Rosaceae covers apple trees and strawberries. Family + form + stature is what
actually catches three unrelated succulent groundcovers.

Identify deliberately gets **no** genus cap: two species of one genus are genuinely
competing answers to "what is this?", and collapsing them would destroy real
information. The asymmetry is the point.

Merging is lossless where it matters — the loser's names survive in the winner's
`alsoKnownAs`, so "Ice plant (also: Pigface, Noon flower)" is *more* useful than
three cards, not less.

### 2.5 `lifecycle` gates `hardiness`

The v3 bug: `winter.survivesWinterOutdoors: false` on a marigold. Technically true,
completely useless — annuals die at frost by design. Presenting it as a warning
implies the user did something wrong.

So `hardiness` requires `setting === 'outdoor'` **and** `lifecycle === 'perennial'`.
This is why `lifecycle` had to be a separate axis from `plantType` rather than
folded into it.

### 2.6 Soil: two orthogonal axes, five textures

v3 had one 10-value enum mixing **native soil texture** (a property of the ground)
with **bagged potting mix** (a product you buy). An area has a texture; a pot has a
mix. Conflated, neither could be matched properly.

Split into `soilTexture` (5 values) and `pottingMix` (4 values).

Five textures, not RHS's six: **`silty` is deliberately excluded.** Consumers
cannot reliably distinguish silt from loam by hand, and it behaves close to loam,
so offering it produces confidently wrong input. A vocabulary the user cannot
apply correctly is worse than a smaller one.

Drainage and moisture are also separate axes, for a reason visible on every plant
label ever printed: **"moist but well-drained"** is a normal requirement and
unexpressible with one field.

### 2.7 pH as bands, with the numbers kept as display

The actionable question is "will this survive in my soil", and almost nobody has
tested to a decimal — so three bands (`acidic`/`neutral`/`alkaline`) plus
`"unknown"` on the input side.

But a *single* band per plant loses the thing that matters, so a plant reports
`phTolerated` (a set) **and** `phPreferred` (one member, forced into the set by the
server). `phTolerated === ["acidic"]` then *is* the ericaceous flag, needing no
extra field — and it is the one pH fact worth hard-warning about, because
rhododendron and blueberry don't sulk in lime, they die of chlorosis.

Alkaline-preference is a real category, not merely the absence of acid-loving
(lilac, clematis, lavender, dianthus, most alpines), which is why this is a
three-value axis rather than two.

`phRange` survives as a nullable display field. It costs nothing and the numbers
are nice on screen.

### 2.8 Watering stays numeric — an interval enum was rejected

A proposed `twice_a_day | daily_bidaily | twice_a_week_weekly | biweekly | monthly`
enum was rejected on two grounds:

1. **Ambiguity.** `twice_a_week_weekly` cannot be turned into a schedule without
   re-interpreting it — is it one or two? That defeats the entire point of a
   reminder-ready field.
2. **Lost expressiveness.** "Every 10 days" is unrepresentable, and `everyNDays: 8`
   cannot be recovered from a bucket.

Bucketing for display is a **client** concern — deriving "weekly-ish" from `8` is
trivial in the other direction. Coarse filtering ("low maintenance") is already
served by `need`.

Two genuine gaps in the v3 model *were* added: `establishmentWeeks` (newly planted
things need far more water — "water well until established" is standard practice)
and `rainfallSufficientWhenEstablished` (which suppresses a perpetual, useless
reminder for a mature hardy shrub).

### 2.9 Light is two scales

`bright_indirect` is meaningless outdoors; "full sun" behind glass is not full sun.
So `sun.outdoor` (4 nursery-standard bands) and `sun.indoor` (3), with the
irrelevant one nulled — reusing the conditional-null pattern already established
for hardiness and container.

`minDirectHours` is retained on both because **placement reports hours**, and
hours-to-hours matching is precise where enum-to-enum is lossy. The enums drive
icons; the number drives matching.

### 2.10 `container` applies indoors

A v3 flaw worth naming: `container` was outdoor-only. But every houseplant is in a
pot, so pot sizing is *more* relevant indoors. Only `frostProofPotNeeded` is
genuinely outdoor-specific — and it earns its place, because a plant can be hardy
in the ground and still die in a pot that freezes through.

### 2.11 Size filters use the range minimum

`maxHeightCm` excludes a candidate when `matureHeightCm.min` exceeds the limit, not
when `.max` does. A plant that is *never* smaller than the limit definitely cannot
fit; one whose range straddles it may be prunable, and the prompt already carries
the constraint. The server filter is a safety net for egregious violations, not a
second opinion on horticulture.

`spreadIndefinite: true` always violates `maxSpreadCm`, because unbounded spread
cannot satisfy a cap.

### 2.12 Repair, never retry; null over guess

Carried forward from v3 and still the governing rule. Strict structured outputs
guarantee shape, so only semantics can drift, and re-running an expensive (often
vision) call over one bad sub-field is a poor trade. Everything repairable is
repaired in place: inverted ranges swapped, cadences clamped, branches made
mutually exclusive, `phPreferred` forced into `phTolerated`, `notes` cleared on a
harmless plant, `borderline` forcing `needsCover`.

What cannot be repaired becomes `null`. **"Unknown" is a state the client renders;
a fabricated hardiness verdict kills a plant.** This is also why an unknown value
never triggers a hard-constraint drop — absence of data is not proof of violation.

---

## 3. Fields added because they would otherwise force a migration

`plantType`, `lifecycle`, `foliageRetention` (the user's own example prompt said
"evergreen" and v3 could not filter it), `growthRate`, `spreadHabit`,
`size.*`, `exposure.windTolerance` (v3 collected the area's `windExposure` but had
no plant-side counterpart, so the field could not be matched at all),
`exposure.saltTolerance`, `safety.thorny`, `flowering`, `pruning`,
`plantingSeasons`, `edible`, `wildlifeValue`, `companionNotes`, `commonProblems`,
`container.repotEveryYears`, `soil.moisturePreferred`,
`soil.waterloggingTolerance`, and on the request side `soilTexture`, `soilPh`,
`drainage`, `floodsSeasonally`, `coastal`, `availableWidthCm/HeightCm`,
`childSafeRequired`, `evergreenRequired`, `excludeRunners`, `maxSpreadCm`,
`preferredPlantTypes`.

On "don't change the live schema later": additive **nullable** fields plus
`schemaVersion` are already non-breaking for a client that ignores unknown keys.
The real migration cost is renaming or re-meaning a field — which is exactly what
v4 spends its breaking change on. Future additions should stay nullable.

---

## 4. Deliberately deferred

- **Server-side profile caching.** The cache key exists and the endpoint is shaped
  for it; the store is not built. This is the highest-value follow-up.
- **Fertilizing spec** mirroring `WateringSpec`. Fertilizing currently exists only
  as a care-plan reminder. Add it when reminders are generated straight from a
  profile.
- **Flowering months** rather than seasons. Seasons are hemisphere-neutral and
  simpler; months would need shifting per hemisphere for no clear gain yet.
- **Propagation** (cuttings/seed/division, timing).
- **Pest/disease detail** beyond `commonProblems` strings — a diagnose endpoint
  (F5) is the right home.
- **`difficulty` splitting.** It currently conflates "hard to keep alive" with
  "high maintenance" — lavender is easy but wants annual pruning. Two fields would
  be more honest; not yet clearly worth it.
- **Catalog linkage.** AI results carry `botanicalName`, not `speciesId`, so
  "Add to plan" cannot populate `PlantItem.speciesId` without a lookup. Needs a
  product decision (see `AI_API.md` §11).

---

## 5. Watch items in production

1. **Truncation.** If `"AI response was truncated"` appears in logs, the schema has
   outgrown the budget again. Raise `PLANTS_AI_MAX_OUTPUT_TOKENS` or trim the list
   schema — do not just retry.
2. **Filter counts.** `Plants AI candidates filtered` logs
   `belowCertaintyFloor` / `constraintViolations` / `duplicates`. High duplicates
   means the prompt is losing the distinctness rule; high violations usually means
   the user's constraints are genuinely unsatisfiable, which is a UI problem, not a
   model one.
3. **Empty outcomes.** A rising rate of `uncertain` may mean photo quality guidance
   is not reaching users. A rising rate of `no_matches` means constraint UX needs
   softening.
