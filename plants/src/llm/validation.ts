/**
 * Request-body validation for the v3 AI inputs (conditions / placement /
 * constraints).
 *
 * These objects steer expensive model calls, so they are validated BEFORE the
 * quota gate and before any provider request: a malformed body must cost the
 * user neither quota nor latency. Every failure returns a human-readable
 * message that the route turns into the standard 400 envelope.
 *
 * Style note: this is hand-rolled rather than zod/joi because the service has
 * no validation dependency and these are the only structured inputs in it.
 */
import {
  Compass,
  HumidityReading,
  LocalConditions,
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
const EFFORTS: readonly string[] = ['low', 'medium', 'any'];
const PURPOSES: readonly string[] = [
  'ornamental_foliage',
  'flowering',
  'edible',
  'fragrant',
  'screening',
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

/** Validates an optional finite number in [min, max]. Returns an error or null. */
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

/** { level, percent? } — shared by house humidity and the spot override. */
function checkHumidity(value: unknown, path: string): string | null {
  if (!isPlainObject(value)) return `${path} must be an object`;
  const levelError = checkEnum(value.level, HUMIDITY_LEVELS, `${path}.level`, true);
  if (levelError) return levelError;
  return checkNumber(value.percent, 0, 100, `${path}.percent`, false);
}

// ──────────────────────────── conditions ────────────────────────────

export function parseConditions(raw: unknown): Parsed<LocalConditions> {
  if (raw === undefined || raw === null) return ok<LocalConditions>();
  if (!isPlainObject(raw)) return fail('conditions must be an object');

  const settingError = checkEnum(raw.setting, ['indoor', 'outdoor'], 'conditions.setting', true);
  if (settingError) return fail(settingError);
  const setting = raw.setting as 'indoor' | 'outdoor';

  const hemisphereError = checkEnum(
    raw.hemisphere,
    HEMISPHERES,
    'conditions.hemisphere',
    false,
  );
  if (hemisphereError) return fail(hemisphereError);

  // The two branches are mutually exclusive: sending the wrong one usually
  // means the client's state is confused, and silently ignoring it would make
  // the model reason about conditions the user never described.
  if (setting === 'indoor') {
    if (raw.outdoor !== undefined) {
      return fail('conditions.outdoor must be omitted when setting is "indoor"');
    }
    if (!isPlainObject(raw.indoor)) {
      return fail('conditions.indoor is required when setting is "indoor"');
    }
    const humidityError = checkHumidity(raw.indoor.humidity, 'conditions.indoor.humidity');
    if (humidityError) return fail(humidityError);
  } else {
    if (raw.indoor !== undefined) {
      return fail('conditions.indoor must be omitted when setting is "outdoor"');
    }
    if (!isPlainObject(raw.outdoor)) {
      return fail('conditions.outdoor is required when setting is "outdoor"');
    }
    const { climateZone, windExposure } = raw.outdoor;
    if (!isPlainObject(climateZone)) {
      return fail('conditions.outdoor.climateZone must be an object');
    }
    const systemError = checkEnum(
      climateZone.system,
      ZONE_SYSTEMS,
      'conditions.outdoor.climateZone.system',
      true,
    );
    if (systemError) return fail(systemError);
    if (
      typeof climateZone.zone !== 'string' ||
      !climateZone.zone.trim() ||
      climateZone.zone.length > 8
    ) {
      return fail('conditions.outdoor.climateZone.zone must be a non-empty string (max 8 chars)');
    }
    const windError = checkEnum(windExposure, WIND, 'conditions.outdoor.windExposure', true);
    if (windError) return fail(windError);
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
    const errors = [
      checkEnum(p.windowDistance, WINDOW_DISTANCES, 'placement.indoor.windowDistance', true),
      checkNumber(p.directSunHours, 0, 24, 'placement.indoor.directSunHours', true),
      checkEnum(p.windowDirection, COMPASS, 'placement.indoor.windowDirection', false),
    ].filter(Boolean);
    if (errors.length) return fail(errors[0] as string);
    if (p.humidityOverride !== undefined) {
      const e = checkHumidity(p.humidityOverride, 'placement.indoor.humidityOverride');
      if (e) return fail(e);
    }
  } else {
    if (!isPlainObject(raw.outdoor)) return fail('placement.outdoor must be an object');
    const p = raw.outdoor;
    const errors = [
      checkNumber(p.directSunHours, 0, 24, 'placement.outdoor.directSunHours', true),
      checkEnum(p.sunDirection, COMPASS, 'placement.outdoor.sunDirection', true),
      checkEnum(p.windOverride, WIND, 'placement.outdoor.windOverride', false),
    ].filter(Boolean);
    if (errors.length) return fail(errors[0] as string);
    if (p.temperatureOffset !== undefined) {
      if (!isPlainObject(p.temperatureOffset)) {
        return fail('placement.outdoor.temperatureOffset must be an object');
      }
      const dirError = checkEnum(
        p.temperatureOffset.direction,
        ['warmer', 'colder'],
        'placement.outdoor.temperatureOffset.direction',
        true,
      );
      if (dirError) return fail(dirError);
      const cError = checkNumber(
        p.temperatureOffset.approxC,
        0,
        30,
        'placement.outdoor.temperatureOffset.approxC',
        false,
      );
      if (cError) return fail(cError);
    }
  }

  return ok(raw as unknown as SuggestPlacement);
}

// ──────────────────────────── constraints ────────────────────────────

export function parseConstraints(raw: unknown): Parsed<SuggestConstraints> {
  if (raw === undefined || raw === null) return ok<SuggestConstraints>();
  if (!isPlainObject(raw)) return fail('constraints must be an object');

  const errors = [
    checkNumber(raw.maxHeightCm, 1, 10_000, 'constraints.maxHeightCm', false),
    checkBoolean(raw.petSafeRequired, 'constraints.petSafeRequired'),
    checkBoolean(raw.mustSurviveWinterOutdoors, 'constraints.mustSurviveWinterOutdoors'),
    checkBoolean(raw.potOnly, 'constraints.potOnly'),
    checkEnum(raw.effort, EFFORTS, 'constraints.effort', false),
  ].filter(Boolean);
  if (errors.length) return fail(errors[0] as string);

  if (raw.purpose !== undefined) {
    if (!Array.isArray(raw.purpose)) return fail('constraints.purpose must be an array');
    for (const p of raw.purpose) {
      if (typeof p !== 'string' || !PURPOSES.includes(p)) {
        return fail(`constraints.purpose entries must be one of: ${PURPOSES.join(', ')}`);
      }
    }
  }

  return ok(raw as unknown as SuggestConstraints);
}

/** Re-exported for tests and for the placement branch inference. */
export function settingOf(
  conditions?: LocalConditions,
  placement?: SuggestPlacement,
): 'indoor' | 'outdoor' | undefined {
  if (conditions) return conditions.setting;
  if (placement?.outdoor) return 'outdoor';
  if (placement?.indoor) return 'indoor';
  return undefined;
}

export type { Compass, HumidityReading };
