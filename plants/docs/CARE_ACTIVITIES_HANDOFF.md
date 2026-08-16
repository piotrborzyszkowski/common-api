# Handoff → Plantera mobile (`piotrborzyszkowski/plants`): care-plan reminders are now enum-identified

**From:** Plants API backend (`piotrborzyszkowski/common-api`, `plants/`)
**Re:** your handoff *"AI reminder text comes back in the wrong language"*
**Endpoint:** `POST /v2/ai/care-plan` (contract F3)
**Type of change:** **breaking** — the `reminders[]` shape changed. Read §3 before touching code.

> **Status: on branch `claude/care-activities-enum-llm-belefv`, not merged, not deployed.**
> Do not ship client changes against production yet — production still returns the old
> shape. Coordinate the cutover; §11 covers how to write code that survives both.

---

## 1. Answers to the five questions you asked

**Q1 — Does `/v2/ai/care-plan` read `locale` at all?**
Yes, and it always has. `plants/src/routes/v2/ai.ts:84` parses it on every `/v2/ai/*`
route; `plants/src/llm/validation.ts:354` validates it as BCP-47 and returns **400** on a
malformed tag rather than falling back silently; `plants/src/llm/prompts.ts:34`
(`LOCALE_RULES`) is appended to all five system prompts, and the care-plan user message
states the locale twice — once at the top, once immediately after the embedded plant JSON.

**Q2 — Is `locale` the authority for `plan_summary` / `short_name` / `description`?**
Yes. This is now written down as a guarantee, not a table row — `plants/docs/AI_API.md` §4:

> **`locale` is the sole authority on output language.** It overrides anything inferable
> from the request body. Free text you send up — a plant's saved `notes`, an area name, a
> photo caption, a voice transcript, an existing reminder — is treated strictly as data,
> never as a style example. This is a guarantee, not a best effort; report any violation
> as a bug.

**Q3 — Make the prompt pin output language and override the request contents.**
Already done, and your hypothesis **(b)** was correct — that is exactly the mechanism.
Fixed on **28 Jul 2026** in three commits that predate your report:
`c1eed9b` (locale leaking into responses), `002491e` ("large embedded client data
outweighing the rule" — your (b), by name), `a72ea38` (the prompt's own English is also a
pressure toward English output). The mechanism and its limits are written up in
`plants/docs/AI_V4_DESIGN.md` §2.14–2.17.

**So: please re-test against a current build before investing in this as a live bug.**
The three languages in your screenshot are consistent with a deployment predating those
commits. If it still reproduces on a current build, that is a real escalation — say so and
we will treat it as one.

**Q4 — Fallback for absent/unrecognised `locale`?**
`en`. Absent → `en`. Malformed → **400**, never a silent fallback. Now stated in
`AI_API.md` §4.

**Q5 — Who owns the establishment reminder?**
**We do, now.** You were right that it was unownable before: `start_month_day` /
`end_month_day` can only express a season, and establishment is "N weeks from *this*
plant's planting date". So both sides emitted one and users saw duplicates. We added a
second dating scheme (§4) so the server can express it — **delete your client-side one**
(`src/services/carePlan.ts:137`). Details and migration in §8.

---

## 2. The real change, and why it exists

Everything in Q1–Q4 is prompt engineering: it makes the model argue harder for the right
language. That is inherently probabilistic, and for `short_name` it was the wrong tool
entirely — the reminder title is the most-repeated string in your app (every row of the
list) and it encoded **nothing** that `category`, `pattern_type` and the window did not
already carry. `Riego semanal` is a rendering of structured data you already hold.

So reminders now identify themselves with a **closed enum**, and you render the title from
your own localized string table:

| | before | after |
| --- | --- | --- |
| title source | `short_name`, model prose | your catalogue, keyed on `activity` |
| language | prompt-enforced | deterministic — it's your string |
| wording | drifts per call | identical across plants |
| icons / grouping | string matching | keyed off the enum |
| dedupe vs. your reminders | impossible | exact match on `activity` |

**What did NOT change:** `description` and `plan_summary` are genuinely generative — they
describe *this plant in this spot* — and remain model-written prose in the request locale.
The enum shrinks the blast radius of a language leak from every title on the list screen to
a detail line. It does not remove your dependency on `locale` being honoured.

---

## 3. The new contract

### Request — unchanged, with one addition you should make

```jsonc
{
  "plant": { /* stored plant record, with the v4 profile inlined as `profile` */ },
  "area": { /* stored area record */ },        // or null
  "existingReminders": [ /* current reminders */ ],
  "conditions": { /* LocalConditions */ },
  "climateContext": "string",
  "locale": "en"
}
```

**Make sure `plantedAt` is present inside `plant`.** It is in your stored record (your §5
says so), and it is what lets us anchor the establishment reminder. Without it we cannot
emit `water_establishment` and you are back to building it yourself.

### Response `200`

```typescript
{
  plan_summary: string;             // localized prose, show before the user accepts
  reminders: CarePlanReminder[];    // 2-6
}

interface CarePlanReminder {
  /** WHAT the job is. Render your title from this. Closed vocabulary — see §5. */
  activity: CareActivity;

  /** Which technique. Legal values depend on `activity`. May be null on any activity. */
  variant: string | null;

  /** Derived server-side from `activity`. Safe to group and filter on. */
  category: "watering" | "fertilizing" | "pruning" | "winter_maintenance" | "other";

  /** FALLBACK title only — localized prose, <= 30 chars. See §6 for when to use it. */
  short_name: string;

  /** Localized prose, 1-2 sentences, specific to this plant in this location. */
  description: string;

  pattern_type: "EVERY_N_WEEKS" | "TIMES_PER_WEEK";
  every_n_weeks: number | null;     // set iff EVERY_N_WEEKS; integer >= 1
  times_per_week: number | null;    // set iff TIMES_PER_WEEK; integer 1-7

  /** How the active window is dated. You MUST branch on this — see §4. */
  anchor: "calendar" | "planted_at";
  start_month_day: string | null;   // "MM-DD";  set iff anchor === "calendar"
  end_month_day: string | null;     // "MM-DD";  set iff anchor === "calendar"
  duration_weeks: number | null;    // integer >= 1; set iff anchor === "planted_at"

  time_of_day: string;              // "HH:MM" 24h, default "09:00"
}
```

### Diff against what you parse today

| field | change |
| --- | --- |
| `activity` | **new**, required |
| `variant` | **new**, required key, nullable value |
| `category` | unchanged shape; now server-derived, so it can no longer contradict the job |
| `short_name` | unchanged shape; **demoted** to fallback |
| `description` | unchanged |
| `anchor` | **new**, required |
| `start_month_day`, `end_month_day` | **now nullable** — null when `anchor === "planted_at"` |
| `duration_weeks` | **new**, required key, nullable value |
| everything else | unchanged |

The two nullable month-days are the breaking part for a strict decoder: if your model
declares them non-optional `String`, decoding will throw on every establishment reminder.

---

## 4. Two ways a reminder is dated — you must branch on `anchor`

| `anchor` | meaning | fields set | fields null |
| --- | --- | --- | --- |
| `"calendar"` | the same seasonal window every year | `start_month_day`, `end_month_day` | `duration_weeks` |
| `"planted_at"` | dated from **this plant's own** planting date | `duration_weeks` | both month-days |

`"calendar"` is what almost every reminder is, and it behaves exactly as today, wrap
included (`11-01` → `02-28` is a real winter window, not corrupt data).

`"planted_at"` computes as:

```
start = plant.plantedAt
end   = plant.plantedAt + duration_weeks * 7 days
```

If the plant has no `plantedAt`, fall back to the date the plant was added to the app.
Do not drop the reminder.

---

## 5. The vocabulary

19 activities, 61 variants. `category` is shown for reference — it arrives on the wire, you
never derive it yourself.

| `activity` | `category` | legal `variant` values |
| --- | --- | --- |
| `water` | watering | `top` · `bottom` · `soak_and_dry` · `keep_evenly_moist` |
| `water_establishment` | watering | `top` · `bottom` · `soak_and_dry` · `keep_evenly_moist` |
| `water_winter_reduced` | watering | `top` · `bottom` · `soak_and_dry` · `keep_evenly_moist` |
| `raise_humidity` | watering | `mist_foliage` · `pebble_tray` · `humidifier` · `group_plants` |
| `fertilize` | fertilizing | `balanced` · `high_nitrogen` · `high_potash` · `ericaceous` · `slow_release` · `foliar` · `organic_matter` |
| `prune` | pruning | `formative` · `maintenance` · `renovation` · `coppice` · `pollard` · `shear` · `pinch` · `sucker_removal` · `fruit_summer` · `fruit_winter` · `cane_thinning` |
| `deadhead` | pruning | `single_blooms` · `shear_over` |
| `harvest` | pruning | `cut_and_come_again` · `single_harvest` · `pick_ripe` |
| `winter_protect` | winter_maintenance | `fleece_wrap` · `mulch_crown` · `pot_insulation` · `cloche` · `move_to_shelter` · `windbreak` |
| `move_indoors` | winter_maintenance | `dark_dormant` · `bright_cool` · `bright_warm` |
| `move_outdoors` | winter_maintenance | `harden_off` · `direct` |
| `repot` | other | `pot_on` · `top_dress` · `refresh_mix` · `root_prune` |
| `mulch` | other | `bark` · `compost` · `gravel` · `straw` |
| `divide` | other | `lift_and_split` · `remove_offsets` |
| `inspect_pests` | other | `pests` · `disease` · `general_check` |
| `clean_leaves` | other | `wipe` · `rinse` |
| `support_stake` | other | `stake` · `tie_in` · `install_frame` · `check_ties` |
| `weed` | other | — |
| `other` | other | — (render `short_name`) |

Source of truth: `plants/src/llm/careActivities.ts`. It drives the JSON schema, the system
prompt and the server-side validation from one table, so those three cannot drift.

**Semantics worth knowing** (they change what the user is told to do):

- `prune/renovation` — hard cut into old wood on a neglected shrub. `prune/maintenance` —
  routine thinning plus dead/damaged/diseased. `prune/shear` — formal hedge or topiary.
  `prune/coppice` — to near ground. `prune/pollard` — back to a permanent framework of old
  trunks. `prune/fruit_summer` + `prune/fruit_winter` — the standard two-pass regime on
  trained fruit; expect both on one plant, that is correct, not a duplicate.
- `mulch` is the growing-season moisture/weed job. Frost protection is
  `winter_protect/mulch_crown`. Different months, different intent, different icon.
- `move_indoors` should always be paired with a `move_outdoors` in spring. If you get one
  without the other, that is a server bug — report it.
- `water_winter_reduced` is the dormant-season cadence. A plant can legitimately have both
  `water` and `water_winter_reduced` with non-overlapping windows.

---

## 6. Rendering rules

### The fallback chain — implement exactly this

```ts
function reminderTitle(r: CarePlanReminder, t: Translator): string {
  // 1. Most specific: a title for this exact technique, if you have one.
  if (r.variant && t.has(`reminder.${r.activity}.${r.variant}`)) {
    return t(`reminder.${r.activity}.${r.variant}`);
  }
  // 2. The activity's own title. Correct on its own — variants are optional detail.
  if (t.has(`reminder.${r.activity}`)) {
    return t(`reminder.${r.activity}`);
  }
  // 3. Server prose. Reached for `other`, and for any activity added to the
  //    vocabulary after this build shipped. Always populated, always localized.
  return r.short_name;
}
```

Three rules that follow from it:

1. **Never drop a reminder with an unknown `activity`.** Treat it as `other` and render
   `short_name`. New activities will be added; a build that discards them shows the user an
   incomplete care plan, which is worse than an untranslated one.
2. **`variant` keys are optional and incremental.** Ship activity-level strings first; add
   variant keys only where the distinction is worth surfacing (`prune/renovation` vs
   `prune/shear` genuinely are different jobs; `water/top` vs `water/bottom` probably is not
   worth a separate title — put that in the body, not the title).
3. **`variant: null` is normal.** It means the plant data did not say which technique
   applies. It is not an error and not a missing field.

### Where each string goes

| field | use |
| --- | --- |
| title (list row + detail header) | your catalogue, per the chain above |
| body / detail text | `description` — server prose, keep rendering verbatim |
| pre-accept summary screen | `plan_summary` — server prose, keep rendering verbatim |
| icon | `activity` (fall back to `category`) |
| section grouping / filters | `category` |
| analytics event | `activity` + `variant`, never the rendered string |

### Starter English catalogue

Imperative, matching your current tone. Translate for `pl` and any other shipped locale;
these are keys, so the tokens themselves never get translated.

```jsonc
{
  "reminder.water": "Water",
  "reminder.water_establishment": "Water while establishing",
  "reminder.water_winter_reduced": "Water (winter)",
  "reminder.raise_humidity": "Raise humidity",
  "reminder.fertilize": "Feed",
  "reminder.prune": "Prune",
  "reminder.deadhead": "Deadhead",
  "reminder.harvest": "Harvest",
  "reminder.winter_protect": "Protect from frost",
  "reminder.move_indoors": "Move indoors",
  "reminder.move_outdoors": "Move back outside",
  "reminder.repot": "Repot",
  "reminder.mulch": "Mulch",
  "reminder.divide": "Divide",
  "reminder.inspect_pests": "Check for pests",
  "reminder.clean_leaves": "Clean the leaves",
  "reminder.support_stake": "Stake and tie in",
  "reminder.weed": "Weed",
  "reminder.other": "Care task",

  // Variant overrides worth having on day one — the rest fall back to the activity.
  "reminder.fertilize.high_nitrogen": "Feed for leafy growth",
  "reminder.fertilize.high_potash": "Feed for flowers and fruit",
  "reminder.fertilize.ericaceous": "Feed with ericaceous feed",
  "reminder.fertilize.slow_release": "Apply slow-release feed",
  "reminder.prune.formative": "Shape the young plant",
  "reminder.prune.renovation": "Hard renovation prune",
  "reminder.prune.coppice": "Coppice",
  "reminder.prune.pollard": "Pollard",
  "reminder.prune.shear": "Clip to shape",
  "reminder.prune.pinch": "Pinch out the tips",
  "reminder.prune.sucker_removal": "Remove suckers",
  "reminder.prune.fruit_summer": "Summer prune",
  "reminder.prune.fruit_winter": "Winter prune",
  "reminder.prune.cane_thinning": "Cut out fruited canes",
  "reminder.repot.pot_on": "Pot on to a larger pot",
  "reminder.repot.top_dress": "Top-dress the pot",
  "reminder.move_outdoors.harden_off": "Harden off",
  "reminder.support_stake.check_ties": "Check the ties"
}
```

---

## 7. Migration, file by file

Paths are from your handoff; verify against current `HEAD`.

1. **`src/api/aiClient.ts:301`** — the care-plan response type. Add `activity`, `variant`,
   `anchor`, `duration_weeks`; make `start_month_day` / `end_month_day` **nullable**. This
   is the one that breaks a strict decoder.
2. **`src/services/carePlan.ts`** — the mapping to your reminder model.
   - Store `activity` and `variant` on the reminder; they are needed at render time, so
     they must survive persistence. **This is a local schema migration** — plan for existing
     stored reminders having neither (see §9).
   - Branch on `anchor` when computing the schedule window (§4).
   - **Delete the hardcoded establishment reminder at `:137`** (§8).
3. **`src/components/ReminderListItem.tsx:154`** — stop rendering `short_name` directly;
   call the fallback chain from §6. `description` continues to render verbatim.
4. **i18n catalogue** — add the keys from §6 for every shipped locale.
5. **Icons** — key them on `activity`, falling back to `category`.
6. **`docs/MOBILE_API.md`** in your repo — it mentions locale once, in a connection table.
   Replace that with the §1 Q2/Q4 guarantee, and document the enum contract.

Backend-side reference material, if your agent can read this repo:
`plants/docs/AI_API.md` §11.1 (rendering rules) and §11.2 (anchors) are the canonical
contract; `plants/src/llm/careActivities.ts` is the vocabulary; `plants/docs/AI_V4_DESIGN.md`
§2.18 records why it was done this way.

---

## 8. The duplicate establishment reminder

**Server owns it. Remove yours.**

You get, on a plant whose profile carries `watering.establishmentWeeks`:

```jsonc
{
  "activity": "water_establishment",
  "variant": "soak_and_dry",
  "category": "watering",
  "short_name": "Water while establishing",
  "description": "Keep the rootball damp twice a week until the roots reach the surrounding soil.",
  "pattern_type": "TIMES_PER_WEEK",
  "every_n_weeks": null,
  "times_per_week": 2,
  "anchor": "planted_at",
  "start_month_day": null,
  "end_month_day": null,
  "duration_weeks": 12,
  "time_of_day": "09:00"
}
```

That is your reminder, dated the way you needed it, in the user's language, and counted
against the plan's 2–6 budget so it does not crowd out other care.

**Migration for users who already have both:** on regenerating a plan, drop any locally
generated establishment reminder for that plant when the response contains a
`water_establishment` entry. Match on your own local marker for the hardcoded one, not on
the title string — the old ones are in whatever language they were created in.

---

## 9. Invariants you can rely on, and edge cases

Guaranteed by server-side post-processing (`clampCarePlanReminder`), not by the model:

- `every_n_weeks >= 1`, `times_per_week` in 1–7, both integers, unused one `null`.
  (Unchanged — still the guarantee that stops your occurrence generator looping forever.)
- `activity` is always one of the §5 tokens. An unrecognised one from the model becomes
  `other`.
- `category` always equals the derivation of `activity`. They cannot disagree.
- `variant` is always either `null` or legal for its `activity`. A variant borrowed from a
  different activity is dropped to `null`, never passed through.
- Exactly one dating scheme is populated, matching `anchor`. Never both, never neither.
- `start_month_day` / `end_month_day` are always a real calendar date when non-null
  (`04-31` is repaired; `02-29` is allowed, since the window recurs annually).
- `duration_weeks` is an integer `>= 1` when non-null.
- `time_of_day` is always a valid `"HH:MM"`.

Edge cases to handle deliberately:

- **Stored reminders from before this change** have no `activity`. Either backfill by
  regenerating the plan, or treat a missing `activity` as `other` and keep rendering the
  stored `short_name`. Do not crash and do not show an empty title.
- **`plan_summary` and `description` are still prose.** If you see a wrong language in
  *those*, that is the original bug and worth reporting with the request body.
- **A plant may legitimately get two reminders of the same `category`** — `water` +
  `water_winter_reduced`, or `prune/fruit_summer` + `prune/fruit_winter`. Same
  `activity` + `variant` + window is a duplicate and a bug; same category is not.

---

## 10. Acceptance tests

Your original test still applies and is still the right one for the locale contract:

1. Same account, same two plants, regenerate the plan with `"locale": "en"` → every
   `description` and `plan_summary` in English. Then `EXPO_PUBLIC_API_LOCALE=pl` → all of it
   in Polish. (Titles are now *your* strings, so they follow the device/app locale
   regardless — which is the point.)

New ones for this change:

2. **Titles never come from the server.** Force `locale: "es"`, keep the app in English:
   every reminder title still renders in English. Only body text turns Spanish.
3. **Unknown activity.** Stub a response with `"activity": "teleport_plant"` → renders as
   `other` with `short_name`, reminder still present in the list.
4. **Establishment anchoring.** A plant with `plantedAt` and a profile carrying
   `establishmentWeeks` → exactly **one** establishment reminder, `anchor: "planted_at"`,
   window computed from `plantedAt`, no duplicate from the client.
5. **Nullable month-days decode.** A `planted_at` reminder decodes without throwing.
6. **Variant fallback.** `activity: "prune"`, `variant: "cane_thinning"` with no
   variant-specific key → renders the generic "Prune", not a blank or a crash.

---

## 11. Shipping order

Production still returns the old shape. To avoid a lockstep release:

1. Ship a **tolerant decoder** first: `activity`, `variant`, `anchor`, `duration_weeks` all
   optional; month-days nullable; missing `activity` → `other`; missing `anchor` →
   `"calendar"`. This build works against both old and new servers.
2. We merge and deploy the backend.
3. Ship the rendering change (catalogue + fallback chain) and delete the client-side
   establishment reminder.

Going straight to step 3 means the app breaks until the backend deploys, and old app
versions in the field must keep working after it deploys — which is exactly what
`short_name` was kept for.

---

## 12. Back to you

1. **Does the language bug still reproduce on a current build?** (§1, Q3.) This determines
   whether we have an open bug or a closed one.
2. **Are the §6 English strings right for your tone?** They are a starting point; you own
   the copy. If you rename keys, tell us — we will keep the docs in sync.
3. **Any activity you need that is missing?** Adding one is cheap on our side but is a
   client release on yours, so we would rather add several at once than drip them.
4. **Confirm `plantedAt` is in the `plant` payload you send.** Everything in §8 depends on
   it.
