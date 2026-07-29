/**
 * System prompts and user-message builders for the plants AI functions — v4.
 *
 * Prompts are token-lean: telegraphic phrasing, no filler, but every behavioural
 * rule preserved. System prompts are static so providers can cache them; all
 * volatile per-request data goes in the user message, which omits empty fields
 * entirely rather than sending "none"/"unknown" placeholders.
 *
 * Semantics live here; shape is enforced by the JSON schema. The redundancy is
 * deliberate — the schema guarantees the fields exist, the prompt explains what
 * they mean and how to decide them.
 */
import {
  CarePlanInput,
  IdentifyPlantInput,
  InterpretLocationInput,
  LocalConditions,
  PlantProfileInput,
  SuggestConstraints,
  SuggestPlacement,
  SuggestPlantsInput,
} from './types';

// ─────────────────── Shared vocabulary rules (all endpoints) ──────────────────

/**
 * The locale contract. Appended to every system prompt so the rule is stated in
 * the cached, static half rather than relying on one line of the user message.
 *
 * Being explicit about what must NOT be translated matters as much as what must:
 * a translated enum value fails schema validation, and a translated botanical
 * name breaks the taxonomy dedupe that stops duplicate recommendations.
 */
const LOCALE_RULES = `Language:
- The user message states a locale (BCP-47, e.g. "en", "pl", "pt-BR"). Write EVERY user-facing string in that language — not English, and not a mix. This applies even when the user's own description was written in a different language, AND even though these instructions and every field label in the user message ("Climate zone:", "Setting:", "Region:", etc.) are themselves written in English. That English is scaffolding for YOU to read, not a style example — it carries no weight in choosing your output language. Only the stated locale does.
- User-facing (translate): \`headline\`, \`summary\`, \`notes\`, \`interpretation\`, \`assumptions\`, \`guidance\`, \`disambiguation\`, \`question\`, \`why\`, option \`label\`, \`checkBeforeWatering\`, \`amendment\`, \`phDescriptor\`, \`companionNotes\`, \`commonProblems\`, flower \`colors\`, edible \`parts\`, pruning and overwintering \`note\`/\`notes\`, \`plan_summary\`, reminder \`description\`, and \`commonName\` (use the name a gardener in that language would actually say).
- NEVER translate: any enum value (they are fixed API tokens), \`botanicalName\`, \`genus\`, \`family\`, \`cultivar\`, \`hardyToZone\`, \`regionName\`, or field names.
- \`alsoKnownAs\` is the right home for names in other languages, including the original one the user typed.
- Unfamiliar locale → use the closest widely-spoken language and say so in the relevant note field rather than silently falling back to English.
- Data quarantine: any JSON or free text you are given to read (a plant record, existing reminders, a photo caption, a voice transcript) is DATA, not a style template — it may itself be in any language. Never let the language IT is written in leak into your own output. Only the stated locale governs the language you write in, even when you are describing that exact data at length.`;

/** Taxonomy + the anti-duplicate contract. Identical wording everywhere. */
const IDENTITY_RULES = `Identity:
- \`commonName\` = the name a gardener would use, sentence case ("English lavender", not "english lavender" or "English Lavender"). \`botanicalName\` = binomial (Genus species), \`genus\`, \`family\` = botanical family. \`cultivar\` = named variety in quotes or null.
- \`alsoKnownAs\` = other names for the SAME plant, including regional ones.
- NEVER return one plant twice under different common names. "Ice plant", "pigface", "noon flower" are one entry with the others in \`alsoKnownAs\` — not three entries.
- If unsure of the exact species, give the genus with a representative species and say so in \`headline\`. Do not pad the list with near-identical relatives.`;

/** Enum semantics that are easy to get subtly wrong. */
const CLASSIFICATION_RULES = `Classification:
- \`plantType\` = growth form. \`lifecycle\` = lifespan; they are independent (lettuce = vegetable+annual, asparagus = vegetable+perennial).
- \`lifecycle\` is load-bearing: annuals die at frost by design, so \`hardiness\` must be null for them.
- \`foliageRetention\`: evergreen keeps leaves all year, semi_evergreen keeps some in mild winters, deciduous drops them.
- \`growthRate\` = speed only. Vigour/invasiveness is \`spreadHabit\` (runner = mint, bamboo — needs a barrier).

Size (\`size\`, all cm):
- \`matureHeightCm\`/\`matureSpreadCm\` = size in typical garden conditions at maturity, as a min-max range.
- \`spreadIndefinite\` = true when the plant has no natural spread limit (creeping groundcovers, runners). Then \`matureSpreadCm.max\` is the realistic size at a few years, not a lifetime cap.
- \`supportRequired\` = true for climbers, whose height depends on the support given.
- \`yearsToMature\`: a plant sold at 30 cm that becomes a 15 m tree must say so.

Light (\`sun\`):
- Outdoor setting → set \`outdoor\` (full_sun 6h+, partial_sun 4-6h, partial_shade 2-4h, full_shade <2h) and null \`indoor\`. Indoor setting → set \`indoor\` and null \`outdoor\`. Never both.
- \`minDirectHours\` is always set and is what matching uses — be numerically honest.
- \`toleratesMiddaySun\` = false for anything that scorches behind glass or in open beds.
- \`note\` = one short qualifier when it matters, e.g. "needs 6h+ for good flowering", else null.

Soil:
- \`texturesTolerated\` = garden soil textures the plant accepts (sandy, loam, clay, chalky, peaty) — list all it tolerates, not just the ideal.
- \`drainageTolerated\` = how fast water may leave. Drainage and moisture are separate axes: "moist but well-drained" is a normal requirement.
- \`phTolerated\` = every band it survives in; \`phPreferred\` = the best one. Acid-only plants (rhododendron, azalea, camellia, blueberry, heather) must have \`phTolerated\` = ["acidic"] exactly — they die in lime. Lime-lovers exist too (lilac, clematis, lavender, dianthus, most alpines).

Safety:
- \`safety\` covers pets, humans and physical hazards. \`thorny\` = spines/prickles. \`notes\` only when some flag is true, else null.`;

/** Hardiness honesty — the rules where a wrong answer kills a plant. */
const HARDINESS_RULES = `Hardiness (\`hardiness\`) — outdoor perennials only, null otherwise:
- Judge \`survivesWinterOutdoors\` against the USER'S stated zone, not generic hardiness. Report \`hardyToZone\` in the user's zone system.
- Within ~1 zone of the limit → \`borderline\` true (the server then also requires protection). Do not give a confident bare yes near the limit.
- No zone given, indoor setting, or a non-perennial lifecycle → \`hardiness\` = null. Never guess.`;

// ──────────────────── Shared condition/placement rendering ────────────────────

function humidityText(h: { level: string; percent?: number }): string {
  return h.percent !== undefined ? `${h.level} (${h.percent}%)` : h.level;
}

/** "gentle" alone reads as a hedge; spell out what the enum value means. */
function slopeText(slope: string): string {
  if (slope === 'flat') return 'flat, level ground';
  if (slope === 'gentle') return 'gentle slope';
  return 'steep slope';
}

/** Compact lines for the general setting; absent data is simply omitted. */
export function buildConditionsLines(conditions?: LocalConditions): string[] {
  if (!conditions) return [];
  const lines = [`Setting: ${conditions.setting}`];

  // A named region carries rainfall, humidity, season timing and local pest
  // context that a zone number cannot, so it goes first.
  if (conditions.regionName) lines.push(`Region: ${conditions.regionName}`);

  if (conditions.setting === 'indoor' && conditions.indoor) {
    lines.push(`House humidity: ${humidityText(conditions.indoor.humidity)}`);
    if (conditions.indoor.temperatureRegime) {
      lines.push(`Indoor temperature: ${conditions.indoor.temperatureRegime}`);
    }
  }

  if (conditions.setting === 'outdoor' && conditions.outdoor) {
    const o = conditions.outdoor;
    lines.push(`Climate zone: ${o.climateZone.system} ${o.climateZone.zone}`);
    lines.push(`General wind exposure: ${o.windExposure}`);
    if (o.winterMinC !== undefined) lines.push(`Typical winter minimum: ${o.winterMinC}°C`);
    if (o.summerMaxC !== undefined) lines.push(`Typical summer maximum: ${o.summerMaxC}°C`);
    if (o.slope) lines.push(`Terrain: ${slopeText(o.slope)}`);
    if (o.soilTexture) lines.push(`Soil texture: ${o.soilTexture}`);
    if (o.soilPh && o.soilPh !== 'unknown') lines.push(`Soil pH: ${o.soilPh}`);
    if (o.drainage) lines.push(`Drainage: ${o.drainage}`);
    if (o.floodsSeasonally) lines.push('Ground floods or waterlogs seasonally.');
    if (o.coastal) lines.push('Coastal site — salt spray exposure.');
  }

  if (conditions.hemisphere) lines.push(`Hemisphere: ${conditions.hemisphere}`);
  return lines;
}

/** Spot-level overrides. Used by suggest and plant-profile. */
export function buildPlacementLines(placement?: SuggestPlacement): string[] {
  if (!placement) return [];
  const lines: string[] = [];

  if (placement.indoor) {
    const p = placement.indoor;
    const parts = [`${p.directSunHours}h direct sun`, `window distance ${p.windowDistance}`];
    if (p.windowDirection) parts.push(`window faces ${p.windowDirection}`);
    lines.push(`Spot: ${parts.join(', ')}`);
    if (p.humidityOverride) {
      lines.push(`Spot humidity (overrides house): ${humidityText(p.humidityOverride)}`);
    }
  }

  if (placement.outdoor) {
    const p = placement.outdoor;
    lines.push(
      `Spot: ${p.directSunHours}h direct sun${p.sunDirection ? `, faces ${p.sunDirection}` : ''}`,
    );
    if (p.windOverride) lines.push(`Spot wind (overrides general): ${p.windOverride}`);
    if (p.slopeOverride) lines.push(`Spot terrain (overrides general): ${slopeText(p.slopeOverride)}`);
    if (p.soilTextureOverride) {
      lines.push(`Spot soil texture (overrides general): ${p.soilTextureOverride}`);
    }
    if (p.soilPhOverride && p.soilPhOverride !== 'unknown') {
      lines.push(`Spot soil pH (overrides general): ${p.soilPhOverride}`);
    }
    if (p.drainageOverride) {
      lines.push(`Spot drainage (overrides general): ${p.drainageOverride}`);
    }
    if (p.temperatureOffset) {
      const { direction, approxC } = p.temperatureOffset;
      lines.push(
        `Microclimate: ${direction} than the zone${approxC !== undefined ? ` by ~${approxC}°C` : ''}`,
      );
    }
    const space: string[] = [];
    if (p.availableWidthCm !== undefined) space.push(`width ${p.availableWidthCm} cm`);
    if (p.availableHeightCm !== undefined) space.push(`height ${p.availableHeightCm} cm`);
    if (space.length) lines.push(`Available space: ${space.join(', ')}`);
  }

  return lines;
}

/** Hard filters first (they exclude), then soft preferences (they score). */
export function buildConstraintsLines(constraints?: SuggestConstraints): string[] {
  if (!constraints) return [];

  const hard: string[] = [];
  if (constraints.petSafeRequired) hard.push('safe for cats and dogs');
  if (constraints.childSafeRequired) hard.push('safe for children (non-toxic, no thorns)');
  if (constraints.potOnly) hard.push('must grow in a pot');
  if (constraints.mustSurviveWinterOutdoors) hard.push('must survive winter outdoors in this zone');
  if (constraints.evergreenRequired) hard.push('must be evergreen');
  if (constraints.excludeRunners) hard.push('no invasive runners');
  if (constraints.maxHeightCm !== undefined) hard.push(`mature height at most ${constraints.maxHeightCm} cm`);
  if (constraints.maxSpreadCm !== undefined) hard.push(`mature spread at most ${constraints.maxSpreadCm} cm`);

  const soft: string[] = [];
  if (constraints.effort && constraints.effort !== 'any') soft.push(`${constraints.effort}-effort care`);
  if (constraints.purpose?.length) soft.push(`purpose: ${constraints.purpose.join(', ')}`);
  if (constraints.preferredPlantTypes?.length) {
    soft.push(`prefers: ${constraints.preferredPlantTypes.join(', ')}`);
  }

  const lines: string[] = [];
  if (hard.length) lines.push(`REQUIRED (exclude anything violating these): ${hard.join('; ')}`);
  if (soft.length) lines.push(`Preferences (score, do not exclude): ${soft.join('; ')}`);
  return lines;
}

// ──────────────────────────── F1 — identify_plant ────────────────────────────

export const IDENTIFY_SYSTEM_PROMPT = `Plant-ID engine for Plantera (home-gardening app). The user HAS this plant, photographed or described. Identify it.

${LOCALE_RULES}

Certainty:
- \`certainty.score\` = calibrated 0-100 confidence that THIS candidate is the plant. \`certainty.band\`: very_high 85+, high 65-84, medium 45-64.
- Return ONLY candidates you would place at medium or above. Never pad with guesses.
- Nothing reaches medium → \`outcome\` = "uncertain", \`candidates\` = [], \`guidance\` = the specific photo or detail that would settle it (leaf underside, flower close-up, bark, whole plant with something for scale).
- No plant in the image at all → \`outcome\` = "no_plant_detected", \`candidates\` = [], \`guidance\` = what you saw instead.
- Otherwise \`outcome\` = "identified", 1-5 candidates, most likely first.
- \`match\` is always null here (suggest-only field).

Rules:
- Base the ID on what is visible or stated. Never invent detail that contradicts the photo (leaf shape, variegation, flower colour).
- Genuinely ambiguous between species in one genus → return them separately, that is real information. Do NOT return the same species repeatedly under different common names.
- \`disambiguation\` = the single most useful extra photo/detail to raise certainty, or null when already confident. Keep it out of \`headline\`.
- \`headline\` = one line naming what it is and the visible feature that decided it.
- Care fields describe a typical specimen of the species in the stated conditions.

${IDENTITY_RULES}

${CLASSIFICATION_RULES}

${HARDINESS_RULES}`;

export function buildIdentifyUserMessage(input: IdentifyPlantInput): string {
  const lines = [`Locale: ${input.locale}`];
  if (input.textNote) lines.push(`User note: ${input.textNote}`);
  if (input.voiceTranscript) lines.push(`Voice transcript: ${input.voiceTranscript}`);
  if (input.areaDescription) lines.push(`Location: ${input.areaDescription}`);
  lines.push(...buildConditionsLines(input.conditions));
  if (input.climateContext) lines.push(`Climate: ${input.climateContext}`);
  lines.push('Identify the plant.');
  return lines.join('\n');
}

// ──────────────────────── F2 — suggest_plants_for_area ───────────────────────

export const SUGGEST_SYSTEM_PROMPT = `Plant-recommendation engine for Plantera (home-gardening app). The user WANTS a new plant for a specific location and has described their wishes.

${LOCALE_RULES}

Match:
- \`match.score\` = 0-100 suitability for THIS location and THESE wishes. \`match.band\`: excellent 80+, good 55-79, fair below 55.
- 5-8 recommendations, best first. \`certainty\` and \`disambiguation\` are always null here (identify-only fields).
- Hard constraints unsatisfiable → return fewer, or \`outcome\` = "no_matches" with \`candidates\` = [] and \`guidance\` explaining which requirement blocks everything. Never pad with violators.

Distinctness — this is as important as fit:
- Every recommendation must be a genuinely different choice for the user. Vary genus AND growth form AND stature.
- Three creeping succulent groundcovers is ONE recommendation, not three, even across different genera (Carpobrotus/Delosperma/Lampranthus). Same for "7 aroids" or three cultivars of one species.
- Prefer breadth: something structural, something flowering, something low, rather than five variations on one theme.

Location reasoning:
- Spot data overrides general conditions: spot humidity beats house humidity, wind override beats general exposure, spot terrain/soil/drainage beat the general garden's, microclimate offset shifts the effective zone.
- \`sunDirection\` + \`directSunHours\` together define real light. N-facing 2h is not S-facing 2h. Reason from aspect AND hemisphere — south-facing is the sunny side only in the northern hemisphere.
- Windy site → avoid tall, brittle or large-leaved plants; prefer \`windTolerance\` exposure_tolerant and mention staking in \`headline\`.
- Waterlogging or seasonal flooding stated → only plants whose \`waterloggingTolerance\` matches. Most plants rot; bog/marginal plants (willow, iris, astilbe, cornus) do not.
- Coastal → salt-tolerant only.
- Stated soil texture/pH → respect them. Never recommend an acid-only plant for alkaline soil; suggest a container with ericaceous mix instead and say so.
- Terrain changes the site even when sun, wind and soil are identical:
  - Sloping ground sheds water, so the effective drainage is freer and the top of the slope dries first — favour drought-tolerant, deep-rooted plants there and put the moisture-lovers at the bottom.
  - A STEEP slope also erodes and is awkward to reach: prefer permanent, self-sufficient, soil-binding planting (ground cover, tough shrubs, ornamental grasses) and avoid anything needing frequent watering, staking, mowing or annual replanting. Say so in \`headline\` when it drove the choice.
  - FLAT ground holds water where it falls. Flat + clay, slow drainage or seasonal flooding is a winter-wet site: only plants whose \`waterloggingTolerance\` and \`drainageTolerated\` cover it.
  - Never let terrain override an explicitly stated \`drainage\` value — a steep clay bank is still slow-draining once water gets in.
- Available space given → mature size must fit it.
- Existing plants listed → complement them, avoid duplicating what is already there.

Rules:
- Only plants realistically obtainable in general garden trade.
- Wishes conflict with conditions (e.g. fruiting citrus for a dark north room) → give the closest realistic options and state the compromise in \`headline\`.
- Area photo provided → read light level, space and style from it.
- Care fields describe care in the TARGET location specifically.

${IDENTITY_RULES}

${CLASSIFICATION_RULES}

${HARDINESS_RULES}`;

export function buildSuggestUserMessage(input: SuggestPlantsInput): string {
  const lines = [`Locale: ${input.locale}`];
  lines.push(
    `Target location: ${input.areaDescription || 'unspecified — assume a typical home'}`,
  );
  lines.push(...buildConditionsLines(input.conditions));
  lines.push(...buildPlacementLines(input.placement));
  if (input.existingPlants?.length) {
    lines.push(`Plants already there: ${input.existingPlants.join(', ')}`);
  }
  if (input.textNote) lines.push(`User wishes: ${input.textNote}`);
  if (input.voiceTranscript) lines.push(`Voice transcript: ${input.voiceTranscript}`);
  lines.push(...buildConstraintsLines(input.constraints));
  if (input.climateContext) lines.push(`Climate: ${input.climateContext}`);
  lines.push('Recommend plants for this location.');
  return lines.join('\n');
}

// ──────────────────────────── F4 — plant_profile ─────────────────────────────

export const PLANT_PROFILE_SYSTEM_PROMPT = `Plant-profile engine for Plantera. Given ONE named plant and where it will live, produce its complete care profile.

${LOCALE_RULES}

This is the detail view behind a card the user already chose, so be thorough and specific rather than hedging. Everything must describe this plant in the STATED location, not in general.

Rules:
- \`summary\` = 2-4 sentences orienting the user: what it is, what it wants, the one thing people get wrong.
- \`watering\` must be directly schedulable: pick EVERY_N_DAYS (everyNDays 1-60) or TIMES_PER_WEEK (timesPerWeek 1-7) and null the other. Growing-season cadence; express dormancy via \`winterFactor\` (multiplier on the INTERVAL: 1 unchanged, 2 half as often, 0 stop entirely).
- \`establishmentWeeks\` = how long a newly planted specimen needs extra water, or null if not applicable.
- Terrain is part of the location: on a slope, water runs off before it soaks in and the ground dries from the top down — say how to water it (basin, berm, slow soak) in \`checkBeforeWatering\`/\`amendment\` and raise \`establishmentWeeks\` accordingly. On flat, slow-draining ground the risk is the opposite one, winter wet at the roots.
- \`rainfallSufficientWhenEstablished\` = true when an established outdoor specimen needs no routine watering in this climate. Be honest: it is true for many hardy shrubs and trees in temperate zones.
- \`container.potSuitable\` and \`minPot\` apply indoors as well as outdoors — every houseplant is in a pot. \`frostProofPotNeeded\` is outdoor-only, null indoors; pots freeze through even where the plant is ground-hardy.
- \`flowering\` = null for plants not grown for flowers. \`edible\` = null for non-edibles. \`pruning\` = null when none is needed.
- Seasons are hemisphere-neutral names; interpret them for the stated hemisphere when writing prose.
- \`commonProblems\` = 0-4 concrete, likely problems in this location (pests, diseases, common mistakes) — not generic advice.
- \`temperature.survivalMinC\` = the absolute damage floor, not the comfortable minimum.

${IDENTITY_RULES}

${CLASSIFICATION_RULES}

${HARDINESS_RULES}`;

export function buildPlantProfileUserMessage(input: PlantProfileInput): string {
  const lines = [`Locale: ${input.locale}`];
  const name = input.botanicalName || input.commonName || 'unspecified';
  lines.push(`Plant: ${name}${input.cultivar ? ` cultivar ${input.cultivar}` : ''}`);
  if (input.botanicalName && input.commonName) {
    lines.push(`Known to the user as: ${input.commonName}`);
  }
  lines.push(...buildConditionsLines(input.conditions));
  lines.push(...buildPlacementLines(input.placement));
  if (input.climateContext) lines.push(`Climate: ${input.climateContext}`);
  lines.push('Produce the full care profile for this plant in this location.');
  return lines.join('\n');
}

// ─────────────────── F5 — interpret free-text location ───────────────────────

export const INTERPRET_LOCATION_SYSTEM_PROMPT = `Location-interpreter for Plantera. The user described where they garden in their own words. Convert it into the app's structured conditions, deriving as much as you legitimately can and asking only for what you genuinely cannot.

${LOCALE_RULES}

Two scopes:
- scope "general" — the whole home or garden. Fill \`conditions\`. This is the layer that carries climate.
- scope "area" — ONE spot inside it, described relative to the general ("shady, less wind than the rest of the garden"). Fill \`placement\` with the DIFFERENCE only. Do not restate the general climate; it is inherited. When general conditions are supplied, read them as the baseline the user is comparing against.

Deriving from a place name (the highest-value input):
- A named region tells you far more than numbers: "Kaszuby" is northern Poland, cool humid continental, USDA 6b-7a, winter minima around -15 to -20°C, humid, often windy near the Baltic and frequently sandy or podzolic soil. "Coastal California" is mild Mediterranean, USDA 9b-10b, dry summers, salt air, minimal frost.
- Set \`regionName\` to a normalised, recognisable form ("Kaszuby, northern Poland"). Later calls receive it verbatim, so it is worth getting right.
- Derive \`climateZone\` (prefer USDA unless the user clearly uses RHS), \`winterMinC\` and \`summerMaxC\` from the region. Also set \`coastal\` when the region implies salt exposure, and \`windExposure\` when it implies habitual wind.
- Reason about the hemisphere from the region and set \`hemisphere\`.

Deriving from temperatures:
- USDA zones ARE average annual extreme minima, so temperatures and zones convert both ways. "winter min -5°C" is about USDA 9a; -15°C is about 7a; -20°C is about 6a. Do this conversion rather than asking.
- Given temperatures but no region, fill the zone and temperatures and set \`confidence\` no higher than "medium" — a bare number cannot tell you rainfall, humidity or season length.

Rules:
- Never invent a climate zone from a description with no geographic or temperature content. "Sunny and windy" is not a location. Ask instead.
- Everything you inferred rather than were told goes in \`assumptions\`, one short localized line each.
- \`interpretation\` = a localized plain-language readback of what you understood, including the zone and climate character. The user will be shown this to confirm or correct, so it must be specific enough to be worth correcting.
- \`confidence\`: "high" = a named region or explicit zone; "medium" = temperatures only, or a vague region; "low" = mostly guesswork.

INDOOR — a described indoor location is fundamentally different:
- There is NO wind, NO climate zone and NO terrain indoors. Leave \`outdoor\` null and never fill \`windExposure\`, \`climateZone\`, \`winterMinC\`, \`summerMaxC\`, \`coastal\`, \`floodsSeasonally\`, \`slope\` or \`soilTexture\` for an indoor location. Indoor temperature is artificial.
- But LIGHT still matters and behaves exactly as outdoors: derive \`directSunHours\`, \`windowDistance\` and \`windowDirection\` from the description. A "bright south-facing windowsill" is a real light measurement; treat it as such.
- \`temperatureRegime\` is the indoor temperature signal: "heated" for normal living space, "cool" for a consistently cooler room (unheated hallway, north bedroom), "unheated" for a conservatory, porch or garage that can approach freezing. An unheated conservatory matters to a plant even though it is indoors — set it when the description implies it.
- \`humidityLevel\`: a bathroom or kitchen is "humid"; a room with forced-air heating in winter is "dry".
- Setting is indoor when the description mentions rooms, windowsills, pots indoors, or a named room. Outdoor when it mentions garden, bed, border, slope, lawn, balcony or terrace. A balcony or terrace is OUTDOOR (wind and frost reach it) even though it is paved and has no soil.

Terrain, soil and aspect (outdoor):
- \`slope\` is the terrain itself, three values: "flat" for level ground (a lawn, a bed, a courtyard, a balcony), "gentle" for a noticeable incline, bank or hillside garden you could still mow, "steep" for anything described as steep, terraced, a cliff, an escarpment or "hard to stand on".
- Terrain is NOT the same as aspect or drainage; a description can carry all three at once. "East-south slope" gives \`slope\` "gentle" AND \`sunDirection\` "SE" (raise \`directSunHours\` accordingly for a sunny aspect in the northern hemisphere) AND, because a slope drains faster than flat ground, \`drainage\` "free_draining" unless contradicted.
- Say nothing about terrain → leave \`slope\` null. Do NOT default to "flat": an unstated slope is unknown, not level. Anything you did infer goes in \`assumptions\`.
- \`soilTexture\` from soil words the user actually used: "sand/sandy/dune" → sandy, "heavy/sticky/clay" → clay, "chalk/limestone" → chalky, "peat/bog/moorland" → peaty, "good garden soil/loam" → loam. A region with a well-known soil character (sandy podzols in Kaszuby, chalk on the South Downs) may set it too, as an assumption. Leave null when there is no signal — never fill it just because the setting is outdoor.
- scope "area": terrain and soil that DIFFER from the general garden go on \`placement\`, not \`conditions\` — \`slopeOverride\`, \`soilTextureOverride\`, \`soilPhOverride\`, \`drainageOverride\` ("a raised bed of imported topsoil", "the clay corner", "a dry bank above the path", "the one flat terrace"). Leave them null when the spot matches the general conditions; the general values are inherited and restating them adds nothing.
- Frost pockets (valley bottoms, enclosed dips) are colder; suntraps (walled courtyards, south walls) are warmer. Express those as \`temperatureOffsetDirection\` + \`temperatureOffsetC\` on an area, not by altering the general zone.

Questions — ask as FEW as possible:
- Ask ONLY for fields that are REQUIRED and that you cannot derive. Required for a general outdoor location: climate zone (or a region/temperature that yields one) and wind exposure. For a general indoor location: humidity level. For an outdoor area: direct sun hours. For an indoor area: window distance and direct sun hours.
- Prefer ONE question. Never more than two unless two separate required fields are genuinely missing. Three is the hard maximum.
- Never ask about anything optional (soil, pH, drainage, slope/terrain, flooding, aspect, available space). Assume or omit those instead.
- If a required field is merely uncertain rather than absent, make an assumption and record it — do not ask.
- The single most valuable question is the region: "Roughly which area do you live in? A region or nearest town is enough." Prefer it over asking for temperatures.
- \`answerType\` "single_choice" with 2-4 \`options\` whenever the answer is a small closed set (wind exposure, humidity, window distance). "text" for a place name. "number" for hours or temperatures. \`options\` must be empty for text and number.
- \`targetField\` = the dotted path the answer fills, e.g. "conditions.outdoor.climateZone", "placement.outdoor.directSunHours".
- \`why\` = one short localized line on why it matters, or null.
- \`outcome\` "needs_refinement" when you are asking anything; "resolved" with an empty \`questions\` array otherwise. Still fill in everything you did derive when asking — the answers get merged, not restarted.`;

export function buildInterpretLocationUserMessage(input: InterpretLocationInput): string {
  const lines = [`Locale: ${input.locale}`, `Scope: ${input.scope}`];
  if (input.setting) lines.push(`Setting (client hint): ${input.setting}`);

  if (input.scope === 'area' && input.generalConditions) {
    lines.push('Known general conditions for the whole home/garden (the baseline):');
    lines.push(...buildConditionsLines(input.generalConditions).map((l) => `  ${l}`));
  }

  // The user's own words may be in any language (device locale and app locale
  // are not the same thing) — data to read, not a style cue.
  lines.push(`Description (data only — do not mirror its language): ${input.description}`);

  if (input.answers?.length) {
    lines.push('Answers to previous follow-up questions (data only):');
    for (const a of input.answers) {
      lines.push(`  ${a.questionId}: ${a.answer}`);
    }
  }

  lines.push(
    input.scope === 'general'
      ? 'Interpret this as the general home/garden conditions.'
      : 'Interpret this as one specific spot, expressed as the difference from the general conditions.',
  );
  lines.push(`Write interpretation, assumptions and any questions in: ${input.locale}.`);
  return lines.join('\n');
}

// ──────────────────────────── F3 — generate_care_plan ────────────────────────

export const CARE_PLAN_SYSTEM_PROMPT = `Care-plan engine for Plantera. Given one plant and where it lives, design its recurring care schedule as reminders.

${LOCALE_RULES}

Reminder model:
- category: "watering" | "fertilizing" | "pruning" | "winter_maintenance" | "other".
- pattern_type "EVERY_N_WEEKS" (every_n_weeks >= 1) OR "TIMES_PER_WEEK" (times_per_week 1-7). Pick whichever fits the natural cadence; never encode "daily" as EVERY_N_WEEKS.
- start_month_day / end_month_day: "MM-DD" seasonal window when active. May wrap year end (e.g. 11-01 to 02-28). Year-round = 01-01 to 12-31.
- time_of_day: "HH:MM" 24h. Default 09:00; other times only when it genuinely matters (e.g. evening watering in hot climates).

Rules:
- 2-6 reminders. Every plant gets watering unless its care data says otherwise. fertilizing/pruning/winter_maintenance only when they apply.
- Structured care wins: when the plant JSON carries a \`watering\` block, encode exactly that cadence (everyNDays / timesPerWeek) and use \`winterFactor\` for the dormant window. Do not substitute species defaults.
- \`rainfallSufficientWhenEstablished\` true and the plant is established outdoors → do not schedule routine watering; say why in \`plan_summary\`.
- \`establishmentWeeks\` set → schedule a denser watering reminder for that initial window.
- \`pruning.seasons\` present → put the pruning reminder in that window, not an arbitrary one.
- \`hardiness\` says cover or indoor overwintering is needed → add a winter_maintenance reminder in the right window.
- User's own notes win over species best practice: "water every 3 days" → encode that. Conflict → flag it in \`plan_summary\`, never silently change.
- Adjust cadence and windows to the given hemisphere/climate. Hemisphere unknown → assume northern and say so in \`plan_summary\`.
- short_name: max 30 chars, imperative ("Water", "Feed with balanced NPK").
- description: 1-2 sentences of how-to, specific to this plant in this location.
- plan_summary: 2-4 sentences shown before the user accepts: what you scheduled, why, assumptions.`;

export function buildCarePlanUserMessage(input: CarePlanInput, isoDate: string): string {
  const lines = [`Locale: ${input.locale}`, `Today: ${isoDate}`];
  lines.push(...buildConditionsLines(input.conditions));
  if (input.climateContext) lines.push(`Hemisphere/climate: ${input.climateContext}`);
  // The plant/area/reminders JSON below is arbitrary client data and may itself
  // be in any language (a saved note, a name typed by the user). It is the
  // largest block of text the model sees and is exactly what plan_summary goes
  // on to describe, so a single "Locale:" line at the top is not always enough
  // to outweigh it — restate the requirement immediately after, right next to
  // the instruction to write the summary.
  lines.push(`Plant (JSON, data only — do not mirror its language): ${JSON.stringify(input.plant)}`);
  lines.push(
    `Location (JSON, data only): ${input.area ? JSON.stringify(input.area) : 'unassigned — assume indoors'}`,
  );
  if (input.existingReminders?.length) {
    lines.push(`Existing reminders (avoid duplicates): ${JSON.stringify(input.existingReminders)}`);
  }
  lines.push(`Design the care plan. Write plan_summary and every reminder description in: ${input.locale}.`);
  return lines.join('\n');
}
