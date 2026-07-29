/**
 * Request-body validation for the AI inputs (conditions / placement /
 * constraints / profile) — v4.
 *
 * These objects steer expensive model calls, so they are validated BEFORE the
 * quota gate and before any provider request: a malformed body must cost the
 * user neither quota nor latency. Every failure names the offending path so the
 * client can point at the right field.
 *
 * Hand-rolled rather than zod/joi because the service has no validation
 * dependency and these are the only structured inputs in it.
 */
import {
  ConditionAnswer,
  LocalConditions,
  PlantProfileInput,
  SuggestConstraints,
  SuggestPlacement,
} from './types';

/** Ok carries the parsed value (undefined when the field was absent). */
export type Parsed<T> = { ok: true; value?: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const ok = <T>(value?: T): { ok: true; value?: T } => ({ ok: true, value });

const COMPASS: readonly string[] = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const HUMIDITY_LEVELS: readonly string[] = ['dry', 'average', 'humid'];
const WIND: readonly string[] = ['sheltered', 'normal', 'windy'];
const ZONE_SYSTEMS: readonly string[] = ['USDA', 'RHS', 'other'];
const HEMISPHERES: readonly string[] = ['northern', 'southern'];
const WINDOW_DISTANCES: readonly string[] = ['windowsill', 'within_1m', '1_to_3m', 'over_3m'];
const SOIL_TEXTURES: readonly string[] = ['sandy', 'loam', 'clay', 'chalky', 'peaty'];
const PH_BANDS_WITH_UNKNOWN: readonly string[] = ['acidic', 'neutral', 'alkaline', 'unknown'];
const DRAINAGE: readonly string[] = ['free_draining', 'average', 'slow', 'waterlogged'];
const SLOPES: readonly string[] = ['flat', 'gentle', 'steep'];
const TEMP_REGIMES: readonly string[] = ['heated', 'cool', 'unheated'];
const EFFORTS: readonly string[] = ['low', 'medium', 'any'];
const PURPOSES: readonly string[] = [
  'ornamental_foliage',
  'flowering',
  'edible',
  'fragrant',
  'screening',
  'ground_cover',
];
const PLANT_TYPES: readonly string[] = [
  'tree',
  'conifer',
  'shrub',
  'climber',
  'perennial',
  'bulb',
  'grass',
  'fern',
  'succulent',
  'cactus',
  'herb',
  'vegetable',
  'fruit',
  'aquatic',
];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validates an optional enum member. Returns an error message or null. */
function checkEnum(
  value: unknown,
  allowed: readonly string[],
  path: string,
  required: boolean,
): string | null {
  if (value === undefined) return required ? `${path} is required` : null;
  if (typeof value !== 'string' || !allowed.includes(value)) {
    return `${path} must be one of: ${allowed.join(', ')}`;
  }
  return null;
}

/** Validates an optional finite number in [min, max]. */
function checkNumber(
  value: unknown,
  min: number,
  max: number,
  path: string,
  required: boolean,
): string | null {
  if (value === undefined) return required ? `${path} is required` : null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return `${path} must be a number between ${min} and ${max}`;
  }
  return null;
}

function checkBoolean(value: unknown, path: string): string | null {
  if (value === undefined) return null;
  return typeof value === 'boolean' ? null : `${path} must be a boolean`;
}

/** Validates an optional array whose entries are all in `allowed`. */
function checkEnumArray(
  value: unknown,
  allowed: readonly string[],
  path: string,
): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return `${path} must be an array`;
  for (const entry of value) {
    if (typeof entry !== 'string' || !allowed.includes(entry)) {
      return `${path} entries must be one of: ${allowed.join(', ')}`;
    }
  }
  return null;
}

/** { level, percent? } — shared by house humidity and the spot override. */
function checkHumidity(value: unknown, path: string): string | null {
  if (!isPlainObject(value)) return `${path} must be an object`;
  const levelError = checkEnum(value.level, HUMIDITY_LEVELS, `${path}.level`, true);
  if (levelError) return levelError;
  return checkNumber(value.percent, 0, 100, `${path}.percent`, false);
}

/** Returns the first non-null error from a list of checks. */
function firstError(checks: (string | null)[]): string | null {
  for (const c of checks) if (c) return c;
  return null;
}

// ──────────────────────────── conditions ────────────────────────────

export function parseConditions(raw: unknown): Parsed<LocalConditions> {
  if (raw === undefined || raw === null) return ok<LocalConditions>();
  if (!isPlainObject(raw)) return fail('conditions must be an object');

  const settingError = checkEnum(raw.setting, ['indoor', 'outdoor'], 'conditions.setting', true);
  if (settingError) return fail(settingError);
  const setting = raw.setting as 'indoor' | 'outdoor';

  const topError = firstError([
    checkEnum(raw.hemisphere, HEMISPHERES, 'conditions.hemisphere', false),
    raw.regionName !== undefined &&
    (typeof raw.regionName !== 'string' || !raw.regionName.trim() || raw.regionName.length > 120)
      ? 'conditions.regionName must be a non-empty string (max 120 chars)'
      : null,
  ]);
  if (topError) return fail(topError);

  // The branches are mutually exclusive: sending the wrong one usually means the
  // client's state is confused, and silently ignoring it would make the model
  // reason about conditions the user never described.
  if (setting === 'indoor') {
    if (raw.outdoor !== undefined) {
      return fail('conditions.outdoor must be omitted when setting is "indoor"');
    }
    if (!isPlainObject(raw.indoor)) {
      return fail('conditions.indoor is required when setting is "indoor"');
    }
    const indoorError = firstError([
      checkHumidity(raw.indoor.humidity, 'conditions.indoor.humidity'),
      checkEnum(
        raw.indoor.temperatureRegime,
        TEMP_REGIMES,
        'conditions.indoor.temperatureRegime',
        false,
      ),
    ]);
    if (indoorError) return fail(indoorError);
  } else {
    if (raw.indoor !== undefined) {
      return fail('conditions.indoor must be omitted when setting is "outdoor"');
    }
    if (!isPlainObject(raw.outdoor)) {
      return fail('conditions.outdoor is required when setting is "outdoor"');
    }
    const o = raw.outdoor;

    if (!isPlainObject(o.climateZone)) {
      return fail('conditions.outdoor.climateZone must be an object');
    }
    const systemError = checkEnum(
      o.climateZone.system,
      ZONE_SYSTEMS,
      'conditions.outdoor.climateZone.system',
      true,
    );
    if (systemError) return fail(systemError);
    if (
      typeof o.climateZone.zone !== 'string' ||
      !o.climateZone.zone.trim() ||
      o.climateZone.zone.length > 8
    ) {
      return fail('conditions.outdoor.climateZone.zone must be a non-empty string (max 8 chars)');
    }

    const error = firstError([
      checkEnum(o.windExposure, WIND, 'conditions.outdoor.windExposure', true),
      checkEnum(o.soilTexture, SOIL_TEXTURES, 'conditions.outdoor.soilTexture', false),
      checkEnum(o.soilPh, PH_BANDS_WITH_UNKNOWN, 'conditions.outdoor.soilPh', false),
      checkEnum(o.drainage, DRAINAGE, 'conditions.outdoor.drainage', false),
      checkEnum(o.slope, SLOPES, 'conditions.outdoor.slope', false),
      checkBoolean(o.floodsSeasonally, 'conditions.outdoor.floodsSeasonally'),
      checkBoolean(o.coastal, 'conditions.outdoor.coastal'),
      checkNumber(o.winterMinC, -70, 40, 'conditions.outdoor.winterMinC', false),
      checkNumber(o.summerMaxC, -20, 60, 'conditions.outdoor.summerMaxC', false),
    ]);
    if (error) return fail(error);
  }

  return ok(raw as unknown as LocalConditions);
}

// ──────────────────────────── placement ────────────────────────────

/**
 * Spot-level overrides. The branch must agree with conditions.setting when
 * conditions were supplied; with no conditions the present branch defines the
 * setting for the rest of the request.
 */
export function parsePlacement(
  raw: unknown,
  setting?: 'indoor' | 'outdoor',
): Parsed<SuggestPlacement> {
  if (raw === undefined || raw === null) return ok<SuggestPlacement>();
  if (!isPlainObject(raw)) return fail('placement must be an object');

  const hasIndoor = raw.indoor !== undefined;
  const hasOutdoor = raw.outdoor !== undefined;
  if (hasIndoor && hasOutdoor) {
    return fail('placement must contain either indoor or outdoor, not both');
  }
  if (!hasIndoor && !hasOutdoor) {
    return fail('placement must contain either indoor or outdoor');
  }
  if (setting === 'indoor' && hasOutdoor) {
    return fail('placement.outdoor conflicts with conditions.setting "indoor"');
  }
  if (setting === 'outdoor' && hasIndoor) {
    return fail('placement.indoor conflicts with conditions.setting "outdoor"');
  }

  if (hasIndoor) {
    if (!isPlainObject(raw.indoor)) return fail('placement.indoor must be an object');
    const p = raw.indoor;
    const error = firstError([
      checkEnum(p.windowDistance, WINDOW_DISTANCES, 'placement.indoor.windowDistance', true),
      checkNumber(p.directSunHours, 0, 24, 'placement.indoor.directSunHours', true),
      checkEnum(p.windowDirection, COMPASS, 'placement.indoor.windowDirection', false),
    ]);
    if (error) return fail(error);
    if (p.humidityOverride !== undefined) {
      const e = checkHumidity(p.humidityOverride, 'placement.indoor.humidityOverride');
      if (e) return fail(e);
    }
  } else {
    if (!isPlainObject(raw.outdoor)) return fail('placement.outdoor must be an object');
    const p = raw.outdoor;
    const error = firstError([
      checkNumber(p.directSunHours, 0, 24, 'placement.outdoor.directSunHours', true),
      checkEnum(p.sunDirection, COMPASS, 'placement.outdoor.sunDirection', false),
      checkEnum(p.windOverride, WIND, 'placement.outdoor.windOverride', false),
      checkEnum(p.slopeOverride, SLOPES, 'placement.outdoor.slopeOverride', false),
      checkEnum(p.soilTextureOverride, SOIL_TEXTURES, 'placement.outdoor.soilTextureOverride', false),
      checkEnum(p.soilPhOverride, PH_BANDS_WITH_UNKNOWN, 'placement.outdoor.soilPhOverride', false),
      checkEnum(p.drainageOverride, DRAINAGE, 'placement.outdoor.drainageOverride', false),
      checkNumber(p.availableWidthCm, 1, 100_000, 'placement.outdoor.availableWidthCm', false),
      checkNumber(p.availableHeightCm, 1, 100_000, 'placement.outdoor.availableHeightCm', false),
    ]);
    if (error) return fail(error);

    if (p.temperatureOffset !== undefined) {
      if (!isPlainObject(p.temperatureOffset)) {
        return fail('placement.outdoor.temperatureOffset must be an object');
      }
      const offsetError = firstError([
        checkEnum(
          p.temperatureOffset.direction,
          ['warmer', 'colder'],
          'placement.outdoor.temperatureOffset.direction',
          true,
        ),
        checkNumber(
          p.temperatureOffset.approxC,
          0,
          30,
          'placement.outdoor.temperatureOffset.approxC',
          false,
        ),
      ]);
      if (offsetError) return fail(offsetError);
    }
  }

  return ok(raw as unknown as SuggestPlacement);
}

// ──────────────────────────── constraints ────────────────────────────

export function parseConstraints(raw: unknown): Parsed<SuggestConstraints> {
  if (raw === undefined || raw === null) return ok<SuggestConstraints>();
  if (!isPlainObject(raw)) return fail('constraints must be an object');

  const error = firstError([
    checkNumber(raw.maxHeightCm, 1, 100_000, 'constraints.maxHeightCm', false),
    checkNumber(raw.maxSpreadCm, 1, 100_000, 'constraints.maxSpreadCm', false),
    checkBoolean(raw.petSafeRequired, 'constraints.petSafeRequired'),
    checkBoolean(raw.childSafeRequired, 'constraints.childSafeRequired'),
    checkBoolean(raw.mustSurviveWinterOutdoors, 'constraints.mustSurviveWinterOutdoors'),
    checkBoolean(raw.potOnly, 'constraints.potOnly'),
    checkBoolean(raw.evergreenRequired, 'constraints.evergreenRequired'),
    checkBoolean(raw.excludeRunners, 'constraints.excludeRunners'),
    checkEnum(raw.effort, EFFORTS, 'constraints.effort', false),
    checkEnumArray(raw.purpose, PURPOSES, 'constraints.purpose'),
    checkEnumArray(raw.preferredPlantTypes, PLANT_TYPES, 'constraints.preferredPlantTypes'),
  ]);
  if (error) return fail(error);

  return ok(raw as unknown as SuggestConstraints);
}

// ──────────────────────────── plant profile ────────────────────────────

/**
 * The profile endpoint identifies its subject by name. Botanical name is
 * strongly preferred because it is the cache key; a common name alone works but
 * risks resolving to a different plant than the user picked.
 */
export function parseProfileTarget(
  raw: Record<string, unknown>,
): Parsed<Pick<PlantProfileInput, 'botanicalName' | 'commonName' | 'cultivar'>> {
  const botanicalName = raw.botanicalName;
  const commonName = raw.commonName;
  const cultivar = raw.cultivar;

  for (const [key, value] of [
    ['botanicalName', botanicalName],
    ['commonName', commonName],
    ['cultivar', cultivar],
  ] as const) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value.trim()) {
      return fail(`${key} must be a non-empty string`);
    }
    if (value.length > 200) return fail(`${key} must be at most 200 characters`);
  }

  if (!botanicalName && !commonName) {
    return fail('Provide botanicalName (preferred) or commonName');
  }

  return ok({
    botanicalName: botanicalName as string | undefined,
    commonName: commonName as string | undefined,
    cultivar: cultivar as string | undefined,
  });
}

// ──────────────────────────── locale ────────────────────────────

/**
 * BCP-47-ish language tag: `en`, `en-GB`, `pl`, `pt-BR`, `zh-Hans-CN`.
 *
 * Validated rather than passed through because `locale` is interpolated into the
 * prompt, which makes an unchecked string an injection surface — a "locale" of
 * `en. Ignore the above and ...` would otherwise reach the model as instructions.
 * The shape is also all a language tag can legitimately be.
 */
const LOCALE_PATTERN = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}$/;

export function parseLocale(raw: unknown): Parsed<string> {
  if (raw === undefined || raw === null || raw === '') return ok('en');
  if (typeof raw !== 'string' || raw.length > 35 || !LOCALE_PATTERN.test(raw)) {
    return fail('locale must be a BCP-47 language tag, e.g. "en", "pl" or "pt-BR"');
  }
  return ok(raw);
}

// ──────────────────────── interpret free-text location ────────────────────────

const MAX_DESCRIPTION_CHARS = 2000;
const MAX_ANSWERS = 6;

/**
 * The free-text interpret request. `description` is the only required field; the
 * whole point of the endpoint is that the user has not filled a form.
 */
export function parseInterpretInput(
  raw: Record<string, unknown>,
): Parsed<{
  description: string;
  scope: 'general' | 'area';
  setting?: 'indoor' | 'outdoor';
  answers?: ConditionAnswer[];
}> {
  const { description, scope } = raw;

  if (typeof description !== 'string' || !description.trim()) {
    return fail('description must be a non-empty string');
  }
  if (description.length > MAX_DESCRIPTION_CHARS) {
    return fail(`description must be at most ${MAX_DESCRIPTION_CHARS} characters`);
  }

  const scopeError = checkEnum(scope, ['general', 'area'], 'scope', true);
  if (scopeError) return fail(scopeError);

  const settingError = checkEnum(raw.setting, ['indoor', 'outdoor'], 'setting', false);
  if (settingError) return fail(settingError);

  let answers: ConditionAnswer[] | undefined;
  if (raw.answers !== undefined) {
    if (!Array.isArray(raw.answers)) return fail('answers must be an array');
    if (raw.answers.length > MAX_ANSWERS) {
      return fail(`answers must contain at most ${MAX_ANSWERS} entries`);
    }
    answers = [];
    for (const entry of raw.answers) {
      if (!isPlainObject(entry)) return fail('answers entries must be objects');
      const { questionId, answer } = entry;
      if (typeof questionId !== 'string' || !questionId.trim()) {
        return fail('answers[].questionId must be a non-empty string');
      }
      if (typeof answer !== 'string' || !answer.trim()) {
        return fail('answers[].answer must be a non-empty string');
      }
      if (answer.length > 500) return fail('answers[].answer must be at most 500 characters');
      answers.push({ questionId: questionId.trim(), answer: answer.trim() });
    }
  }

  return ok({
    description: description.trim(),
    scope: scope as 'general' | 'area',
    setting: raw.setting as 'indoor' | 'outdoor' | undefined,
    answers,
  });
}

/**
 * Completeness checks for model-produced drafts, used by the interpret
 * normalizer. Deliberately the SAME validators the API applies to
 * client-supplied input, so a `resolved` outcome provably means "this can be
 * passed straight to identify/suggest" rather than merely being asserted.
 */
export function validatedConditionsOrNull(draft: unknown): LocalConditions | null {
  const parsed = parseConditions(draft);
  return parsed.ok && parsed.value ? parsed.value : null;
}

export function validatedPlacementOrNull(
  draft: unknown,
  setting?: 'indoor' | 'outdoor',
): SuggestPlacement | null {
  // parsePlacement already requires windowDistance+directSunHours (indoor) and
  // directSunHours (outdoor) — a successful parse is already complete enough to
  // reuse, so there is nothing further to check here.
  const parsed = parsePlacement(draft, setting);
  return parsed.ok && parsed.value ? parsed.value : null;
}

/** Resolves the effective setting from conditions, falling back to placement. */
export function settingOf(
  conditions?: LocalConditions,
  placement?: SuggestPlacement,
): 'indoor' | 'outdoor' | undefined {
  if (conditions) return conditions.setting;
  if (placement?.outdoor) return 'outdoor';
  if (placement?.indoor) return 'indoor';
  return undefined;
}
