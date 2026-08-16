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

### 2.13 Free-text location interpretation (F5)

`conditions` is the biggest quality lever in the API and also the least likely to
be filled in: nobody completes a form asking for their USDA zone, wind exposure
and soil texture. So the input is one text field, and the model does the work.

Three decisions worth recording:

- **`outcome: "resolved"` is verified, not asserted.** The draft is run through
  the *same* `parseConditions` / `parsePlacement` used on client-supplied input.
  That makes "resolved" mean something checkable — the object can be passed
  straight into identify/suggest — instead of being the model's opinion. It also
  means a model that claims success while omitting a climate zone is corrected
  rather than believed.
- **A complete result discards any questions the model asked anyway.** Onboarding
  that interrogates the user is worse than onboarding that states an assumption,
  so a question is only ever shown when it is genuinely blocking. Questions are
  capped at three, and the prompt is told to prefer one.
- **A place name is treated as more valuable than temperatures.** "Kaszuby"
  yields rainfall pattern, humidity, season timing, likely soil and habitual wind;
  "-18°C" yields one number. Hence `regionName` on `LocalConditions`, passed
  verbatim to every later call, and a prompt that prefers asking for a region over
  asking for temperatures. Temperatures are still accepted and converted, since
  USDA zones *are* average annual extreme minima.

`sunDirection` became optional as part of this: forcing a compass answer out of
someone describing "a shady corner" is exactly the interrogation the endpoint
exists to avoid, and `directSunHours` carries most of the signal.

The field is also defined as **the direction the spot is open to**, not as "the
aspect the spot faces". The two are the same thing horticulturally, but only the
first survives being turned into a question for a non-gardener. "Aspect" invites a
client to ask *"stand in the spot — which way are you looking?"*, which is a fact
about the person and not about the place; "where is the sun?" is worse still, since
the answer is due south from every northern-hemisphere spot, shaded or not. What
distinguishes a sunny terrace from a shaded one is which side is **blocked**, so
that is what the field asks for. It also keeps `hemisphere` out of the client's
question text, since openness is hemisphere-independent while "the sunny side" is
not.

The test case that settles the definition: a bed with tall trees close in on its
south side is `E` or `W`, not `S`. Under "aspect" or "where's the sun" it reads as
`S` — the worst possible answer, since `S` is exactly the direction the plant will
never see. Both prompts were aligned to this: the interpret-location prompt derives
the aspect from named obstructions and pulls `directSunHours` down to match, and
the rendered placement line says *"open to the W (the unobstructed side, where sun
reaches it from)"* rather than *"faces W"*, so suggest and plant-profile read the
value the same way without the rule being duplicated into three prompts.

Indoor is handled by omission rather than by special cases — no wind, no zone, no
soil, no flooding — with two exceptions that matter horticulturally: **light works
exactly as outdoors** (a south-facing windowsill is a real measurement), and
`temperatureRegime` distinguishes a heated room from an unheated conservatory,
where winter cold reaches the plant despite being indoors.

**Known product tension:** `LocalConditions.setting` is exclusive, but a user can
own both a garden and houseplants. Since the API is stateless, this is entirely a
client storage question — the right model is N locations each with N areas, of
which "one indoor + one outdoor" is simply the common case. The advice in
`AI_API.md` §10 is to store a list from the start even if the UI shows two, because
retrofitting a list later means migrating user data.

Two related gaps, both deliberate:

- **Greenhouses and polytunnels fit neither setting.** They have full sunlight and
  real seasons (so not `indoor`), but no wind and frost moderated by roughly a zone
  (so not `outdoor`). The closest current fit is `indoor` +
  `temperatureRegime: "unheated"`, which gets light and cold approximately right
  while losing hardiness reasoning. A third setting value would be the honest fix,
  but it widens an enum every client must handle — worth doing only once there is
  demand.
- **`temperatureRegimeOverride` was added to `IndoorPlacement`** so an unheated
  conservatory inside a heated home is expressible as an *area* rather than forcing
  a whole second general profile. Without it, the one indoor field that varies most
  between rooms had no area-level override.

### 2.14 Locale is validated, not passed through

`locale` is interpolated into the prompt, which makes an unchecked string an
injection surface — a "locale" of `en. Ignore the above and …` would arrive as
instructions. It is therefore validated against a BCP-47 shape and a malformed tag
is a `400` rather than a silent fallback to English.

The locale contract moved into the **static** half of every system prompt rather
than relying on one line of the user message, so it benefits from prompt caching
and is stated once. It is explicit in both directions, because what must *not* be
translated matters as much as what must: a translated enum value fails schema
validation, and a translated `botanicalName` breaks the taxonomy dedupe that stops
duplicate recommendations. `commonName` *is* translated — a Polish user wants
"lawenda" — with the original name preserved in `alsoKnownAs`.

The one honest gap: the server's fallback refinement question cannot be localised,
since it is synthesized without a model call. Rather than pretend otherwise, every
question carries **`localized: boolean`** so a client knows exactly when to
substitute its own copy, keyed on `targetField`.

**Position in the prompt matters, not just wording.** `LOCALE_RULES` originally sat
near the *end* of every system prompt, after all the field-specific instructions
that generate the content it governs — the weakest position for an instruction to
hold, since the model has already "decided" most of the response by the time it
reads it. Observed in production: a candidate's `disambiguation` field came back
in Spanish while every other field on the same response — including `headline`
right next to it — was correctly in English, with `locale: "en"` explicitly
requested. It moved to be the first block after the one-line role description in
every prompt (primacy over recency, since there is nothing to put after it without
duplicating text). This is a mitigation, not a proof: nothing server-side can
force a model's per-token language choice, so treat an occasional stray field as
a residual risk rather than a solved one, and watch for it in a real feedback
channel rather than only trusting this fix.

### 2.15 Display names are sentence-cased server-side

The model was asked for `commonName` but not told a casing convention, so it
returned whatever it felt like — usually all-lowercase ("ice plant"), sometimes
Title Case, inconsistently. Consistent with every other display value in this
layer, this is now enforced rather than requested: `commonName` and each
`alsoKnownAs` entry are sentence-cased in `aiNormalize.ts` regardless of what the
model returned, and the prompt asks for it too as a first-pass nudge.

Sentence case ("English lavender"), not Title Case ("English Lavender"), matching
the convention already established in the mock fixtures. Title Case was rejected
because it mishandles names with lowercase particles ("Lily of the valley" would
become "Lily Of The Valley") and because capitalizing every word requires a
stopword list to get right, which is more machinery than a display nicety
justifies. Deduplication against `alsoKnownAs` still compares the raw
lowercased value, so "Ice Plant" and "ice plant" from the model correctly collapse
into one entry before the display casing is applied.

### 2.16 A second, distinct locale leak: large embedded client data outweighs the rule

§2.14 fixed one leak (a short field drifting into the wrong language) by moving
`LOCALE_RULES` to the front of the system prompt. A second, structurally different
leak then showed up: a **`generate_care_plan` response came back entirely in
Spanish** — not one stray field, the whole `plan_summary` — with `locale: "en"`
correctly set.

The mechanism is different enough to need its own fix. `buildCarePlanUserMessage`
embeds the client's `plant` object verbatim via `JSON.stringify` — potentially a
large blob, and one that routinely contains free text the user typed earlier (a
saved name, a note) which may itself be in another language. `plan_summary` is
then asked to describe *that exact object* at length. A single "Locale: en" line
placed once, however early, is competing with a large block of same-context
foreign-language text that the response is directly about — front-loading the
rule doesn't fix a signal-strength problem, only a primacy problem.

Two changes, layered:

- **Data quarantine, stated once in `LOCALE_RULES`:** "any JSON or free text you
  are given to read... is DATA, not a style template... never let the language IT
  is written in leak into your own output." This names the failure mode
  explicitly rather than trusting the general translate/don't-translate rule to
  cover it by implication.
- **Sandwiching the locale requirement around the embedded blob** in the two
  builders that pass through large amounts of client-supplied free text
  (`buildCarePlanUserMessage`, `buildInterpretLocationUserMessage`): the JSON/text
  itself is now labelled inline (`"data only — do not mirror its language"`), and
  the locale is restated a second time immediately after it, right next to the
  instruction that triggers the prose generation it governs. `identify`/`suggest`/
  `plant-profile` don't embed comparable client free text and were left as-is.

Same caveat as §2.14: this raises the odds, it doesn't guarantee them. Nothing
server-side can force a model's per-token language choice when the immediate
context is saturated with another language. Treat a recurrence as a real signal
to escalate (larger model, an explicit two-pass translate-check, or refusing to
embed raw client text at all) rather than assuming the prompt is now bulletproof.

### 2.17 The bigger structural risk: this file's own English, present on every call

§2.16 is about client data occasionally being in a third language. There is a
more pervasive version of the same risk that has nothing to do with what the
client sends: every system prompt here is authored in English, and
`buildConditionsLines`/`buildPlacementLines`/`buildConstraintsLines` — shared by
all five endpoints — inject plain-English label lines into *every* user message
regardless of locale ("Climate zone: USDA 6b", "Setting: outdoor",
"Region: Kaszuby", "REQUIRED (exclude anything violating these): ..."). A request
for `locale: "pl"` is therefore never English-content-free: the instructions are
English, the scaffolding around the data is English, and (correctly, by design)
`botanicalName`/`genus`/`family`/enum values stay English in both directions.
Asking for Polish output means asking the model to swim against a lot of English
in its own context window on every single call, not only on the ones where a
client happens to have stored foreign-language data.

Writing "write in the requested locale" is necessary but, per §2.16, not
sufficient once there is enough competing English text — and this time the
competing text is not an edge case, it is the prompt's baseline shape.
`LOCALE_RULES` now says so explicitly: the instructions and every field label are
"scaffolding for you to read, not a style example — it carries no weight in
choosing your output language." This is deliberately broader than the §2.16 data
quarantine line, because it needed to cover the prompt's own authorship, not just
client-supplied JSON.

**This has not been verified against a live model call** — this environment has
no OpenAI access, so every claim about actual model behavior in this section is
reasoned from the code (what text is actually in the prompt) rather than
observed. Treat non-English locales, especially ones under-represented in typical
training data, as the highest-risk path to test first before shipping this more
broadly, and watch specifically for output that stays in English despite a
non-English `locale` — the mirror image of the two leaks already seen.

### 2.18 Reminder titles moved from prose to an enum (breaking)

§2.14–2.17 all work the same way: they make the prompt argue harder for the right
output language. That is the only tool available for genuinely generative text,
and it is inherently probabilistic — §2.16 says so outright. The remaining move is
to stop generating the text at all where it carries no information.

`short_name` was the clearest case. It is the most-repeated string in the app
(every row of the reminder list), and it encoded nothing that `category`,
`pattern_type` and the window did not already state — "Riego semanal" is a
rendering of structured data the client already holds. Paying a model to write it
and then hoping for the right language was the wrong trade, so reminders now carry
`activity`, a closed vocabulary the client renders its own localized title from.
Titles become deterministic in the user's language, identical across plants, and
usable as icon and grouping keys.

Note what this does **not** fix: `description` and `plan_summary` are genuinely
generative — specific to this plant in this spot — and stay prose under the same
probabilistic guarantee. The enum shrinks the blast radius of a locale leak from
every title on the list screen to a detail line; it does not retire §2.14–2.17.

Three decisions inside it worth recording:

- **`activity` + `variant`, not one flat enum.** Real horticulture distinguishes
  a light summer tidy from a hard renovation cut into old wood, and a gardener who
  confuses them loses the plant — but folding that into the activity list
  (`prune_renovation`, `prune_coppice`, `prune_shear`, …) explodes it and makes
  every client's string table combinatorial. Two axes keep the activity list
  short enough to translate exhaustively while the variant carries the technique.
  Variants are optional by design: a title rendered from `activity` alone is
  always correct, so a client can adopt the axis incrementally.
- **`short_name` retained as a fallback**, against the instinct to delete it in a
  breaking change. The vocabulary will grow, and a mobile build has no translation
  for a token that did not exist when it shipped. A few tokens per reminder buys
  forward compatibility for every future addition, and it is the only renderable
  thing when `activity` is `other`. `category` went the other way — derived from
  `activity` server-side, on the §2.12 principle that a field the model cannot
  emit is a field it cannot get wrong.
- **`anchor: "planted_at"` fixes a contract gap, not a language one.** The client
  was building its own establishment reminder in hardcoded English because
  `start_month_day`/`end_month_day` can only express a season, and establishment
  is "N weeks from *this* plant's planting date" (§2.8's `establishmentWeeks`).
  Neither side could own it; both emitted one; users saw duplicates. Adding a
  second dating scheme lets the server own it, which is the only way the reminder
  gets localized at all.

The cost is that the vocabulary is now a client contract — a rename shows up as
untranslated titles on devices in the field. `careActivities.ts` is the single
source of truth for schema, prompt and post-processing so the three cannot drift,
and `careActivities.test.ts` guards that. Keep the list conservative: every
addition is a client release before it is renderable.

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
`preferredPlantTypes`; and from F5, `regionName`, `winterMinC`, `summerMaxC` and
`indoor.temperatureRegime`.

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
