/**
 * Tests for F5 — free-text location interpretation.
 *
 * The central guarantee under test: `outcome: "resolved"` is decided by running
 * the draft through the same validator the API applies to client-supplied input,
 * so "resolved" provably means "this can be passed straight to identify/suggest"
 * rather than merely being asserted by the model.
 */
import { normalizeInterpretResponse, MAX_QUESTIONS } from '../src/services/aiNormalize';
import {
  validatedConditionsOrNull,
  validatedPlacementOrNull,
} from '../src/llm/validation';

/** Runs the normalizer with the real validators, as the service does. */
function normalize(raw: unknown, ctx: Parameters<typeof normalizeInterpretResponse>[1]) {
  return normalizeInterpretResponse(
    raw,
    ctx,
    validatedConditionsOrNull,
    validatedPlacementOrNull,
  );
}

/** Loose nested access, for reaching into fixture objects to mutate one field. */
function at(obj: unknown, ...path: string[]): Record<string, unknown> {
  let cur = obj as Record<string, unknown>;
  for (const key of path) cur = cur[key] as Record<string, unknown>;
  return cur;
}

const GENERAL = { scope: 'general' as const };
const AREA = { scope: 'area' as const };

/** A model response for a fully-derived outdoor region. */
function outdoorResolved(overrides: Record<string, unknown> = {}) {
  return {
    outcome: 'resolved',
    setting: 'outdoor',
    confidence: 'high',
    interpretation: 'Kaszuby, northern Poland — USDA 6b, humid continental, often windy.',
    assumptions: ['Derived USDA 6b from the region.'],
    conditions: {
      regionName: 'Kaszuby, northern Poland',
      hemisphere: 'northern',
      indoor: null,
      outdoor: {
        climateZoneSystem: 'USDA',
        climateZone: '6b',
        winterMinC: -18,
        summerMaxC: 26,
        windExposure: 'windy',
        soilTexture: 'sandy',
        soilPh: 'acidic',
        drainage: 'free_draining',
        slope: 'gentle',
        floodsSeasonally: false,
        coastal: true,
      },
    },
    placement: null,
    questions: [],
    ...overrides,
  };
}

describe('general outdoor interpretation', () => {
  it('resolves a named region into complete, valid conditions', () => {
    const res = normalize(outdoorResolved(), GENERAL);

    expect(res.schemaVersion).toBe(4);
    expect(res.outcome).toBe('resolved');
    expect(res.questions).toEqual([]);
    expect(res.confidence).toBe('high');

    const c = res.conditions!;
    expect(c.setting).toBe('outdoor');
    expect(c.regionName).toBe('Kaszuby, northern Poland');
    expect(c.hemisphere).toBe('northern');
    expect(c.outdoor).toEqual({
      climateZone: { system: 'USDA', zone: '6b' },
      windExposure: 'windy',
      soilTexture: 'sandy',
      soilPh: 'acidic',
      drainage: 'free_draining',
      slope: 'gentle',
      floodsSeasonally: false,
      coastal: true,
      winterMinC: -18,
      summerMaxC: 26,
    });
    // Nothing indoor-only leaks onto an outdoor result.
    expect(c.indoor).toBeUndefined();
  });

  it('drops an unusable slope value instead of passing it through', () => {
    const raw = outdoorResolved();
    at(raw, 'conditions', 'outdoor').slope = 'terraced'; // not in the enum
    const res = normalize(raw, GENERAL);
    // Still resolved — slope is optional, so a bad value costs the field, not
    // the whole interpretation.
    expect(res.outcome).toBe('resolved');
    expect(res.conditions!.outdoor!.slope).toBeUndefined();
  });

  it('leaves slope absent when the model says nothing about terrain', () => {
    const raw = outdoorResolved();
    at(raw, 'conditions', 'outdoor').slope = null;
    const res = normalize(raw, GENERAL);
    expect(res.conditions!.outdoor!.slope).toBeUndefined();
    expect('slope' in res.conditions!.outdoor!).toBe(false);
  });

  it('is incomplete without a climate zone, however much else is derived', () => {
    // "sunny, windy" — no geographic content, so a zone would be invention.
    const res = normalize(
      outdoorResolved({
        outcome: 'resolved', // model claims success…
        conditions: {
          regionName: null,
          hemisphere: null,
          indoor: null,
          outdoor: {
            climateZoneSystem: null,
            climateZone: null,
            winterMinC: null,
            summerMaxC: null,
            windExposure: 'windy',
            soilTexture: null,
            soilPh: null,
            drainage: null,
            floodsSeasonally: null,
            coastal: null,
          },
        },
        questions: [],
      }),
      GENERAL,
    );

    // …but the validator disagrees, and completeness wins.
    expect(res.outcome).toBe('needs_refinement');
    expect(res.conditions).toBeNull();
    expect(res.questions).toHaveLength(1);
    expect(res.questions[0].targetField).toBe('conditions.outdoor.climateZone');
  });

  it('is incomplete without wind exposure', () => {
    const raw = outdoorResolved();
    at(raw, 'conditions', 'outdoor').windExposure = null;
    expect(normalize(raw, GENERAL).outcome).toBe('needs_refinement');
  });

  it('discards questions once the result is already complete', () => {
    // Never ask the user something non-blocking.
    const res = normalize(
      outdoorResolved({
        outcome: 'needs_refinement',
        questions: [
          {
            id: 'soil',
            question: 'What is your soil like?',
            why: null,
            answerType: 'text',
            options: [],
            targetField: 'conditions.outdoor.soilTexture',
          },
        ],
      }),
      GENERAL,
    );
    expect(res.outcome).toBe('resolved');
    expect(res.questions).toEqual([]);
  });

  it('keeps the derived readback and assumptions for user confirmation', () => {
    const res = normalize(outdoorResolved(), GENERAL);
    expect(res.interpretation).toContain('USDA 6b');
    expect(res.assumptions).toEqual(['Derived USDA 6b from the region.']);
  });
});

describe('general indoor interpretation', () => {
  function indoorResolved(overrides: Record<string, unknown> = {}) {
    return {
      outcome: 'resolved',
      setting: 'indoor',
      confidence: 'medium',
      interpretation: 'A heated home with average humidity.',
      assumptions: [],
      conditions: {
        regionName: null,
        hemisphere: null,
        indoor: {
          humidityLevel: 'average',
          humidityPercent: null,
          temperatureRegime: 'heated',
        },
        outdoor: null,
      },
      placement: null,
      questions: [],
      ...overrides,
    };
  }

  it('resolves humidity and the indoor temperature regime', () => {
    const res = normalize(indoorResolved(), GENERAL);
    expect(res.outcome).toBe('resolved');
    expect(res.conditions!.indoor).toEqual({
      humidity: { level: 'average' },
      temperatureRegime: 'heated',
    });
  });

  it('captures an unheated conservatory, where winter cold matters indoors', () => {
    const raw = indoorResolved();
    at(raw, 'conditions', 'indoor').temperatureRegime = 'unheated';
    expect(normalize(raw, GENERAL).conditions!.indoor!.temperatureRegime).toBe('unheated');
  });

  it('never carries wind or a climate zone indoors, even if the model sends them', () => {
    const res = normalize(
      indoorResolved({
        conditions: {
          regionName: 'Kaszuby',
          hemisphere: 'northern',
          indoor: { humidityLevel: 'humid', humidityPercent: 70, temperatureRegime: 'heated' },
          // Indoor has no wind and no zone; this branch must be ignored entirely.
          outdoor: {
            climateZoneSystem: 'USDA',
            climateZone: '6b',
            winterMinC: -18,
            summerMaxC: 26,
            windExposure: 'windy',
            soilTexture: 'sandy',
            soilPh: null,
            drainage: null,
            floodsSeasonally: null,
            coastal: null,
          },
        },
      }),
      GENERAL,
    );

    expect(res.outcome).toBe('resolved');
    expect(res.conditions!.outdoor).toBeUndefined();
    expect(res.conditions!.indoor!.humidity).toEqual({ level: 'humid', percent: 70 });
    // regionName is still useful indoors (season timing, daylight length).
    expect(res.conditions!.regionName).toBe('Kaszuby');
  });

  it('asks for humidity when it could not be derived', () => {
    const raw = indoorResolved();
    at(raw, 'conditions', 'indoor').humidityLevel = null;
    const res = normalize(raw, GENERAL);
    expect(res.outcome).toBe('needs_refinement');
    expect(res.questions[0].targetField).toBe('conditions.indoor.humidity');
  });
});

describe('area interpretation — the difference from the general', () => {
  function areaOutdoor(overrides: Record<string, unknown> = {}) {
    return {
      outcome: 'resolved',
      setting: 'outdoor',
      confidence: 'medium',
      interpretation: 'A shadier, more sheltered corner than the rest of the garden.',
      assumptions: ['Read "shady" as about 2 hours of direct sun.'],
      conditions: null,
      placement: {
        indoor: null,
        outdoor: {
          directSunHours: 2,
          sunDirection: null,
          windOverride: 'sheltered',
          slopeOverride: null,
          soilTextureOverride: null,
          soilPhOverride: null,
          drainageOverride: null,
          temperatureOffsetDirection: null,
          temperatureOffsetC: null,
          availableWidthCm: null,
          availableHeightCm: null,
        },
      },
      questions: [],
      ...overrides,
    };
  }

  it('resolves "shady, less wind than general" without demanding an aspect', () => {
    const res = normalize(areaOutdoor(), {
      ...AREA,
      generalSetting: 'outdoor',
    });

    expect(res.outcome).toBe('resolved');
    expect(res.placement!.outdoor).toEqual({ directSunHours: 2, windOverride: 'sheltered' });
    // sunDirection is optional precisely so this flow needs no extra question.
    expect(res.placement!.outdoor!.sunDirection).toBeUndefined();
  });

  it('carries terrain and soil that differ from the rest of the garden', () => {
    // "a steep bank of heavy clay at the bottom of the garden" — the spot
    // differs from the plot in terrain and soil, not in climate.
    const raw = areaOutdoor();
    const outdoor = at(raw, 'placement', 'outdoor');
    outdoor.slopeOverride = 'steep';
    outdoor.soilTextureOverride = 'clay';
    outdoor.soilPhOverride = 'alkaline';
    outdoor.drainageOverride = 'slow';

    const res = normalize(raw, { ...AREA, generalSetting: 'outdoor' });

    expect(res.outcome).toBe('resolved');
    expect(res.placement!.outdoor).toEqual({
      directSunHours: 2,
      windOverride: 'sheltered',
      slopeOverride: 'steep',
      soilTextureOverride: 'clay',
      soilPhOverride: 'alkaline',
      drainageOverride: 'slow',
    });
    // The area layer carries only the difference; climate stays on the general.
    expect(res.conditions).toBeNull();
  });

  it('omits spot terrain and soil that match the general conditions', () => {
    const res = normalize(areaOutdoor(), { ...AREA, generalSetting: 'outdoor' });
    const outdoor = res.placement!.outdoor!;
    for (const key of ['slopeOverride', 'soilTextureOverride', 'soilPhOverride', 'drainageOverride']) {
      expect(key in outdoor).toBe(false);
    }
  });

  it('carries a microclimate offset for a frost pocket or suntrap', () => {
    const raw = areaOutdoor();
    const outdoor = at(raw, 'placement', 'outdoor');
    outdoor.temperatureOffsetDirection = 'colder';
    outdoor.temperatureOffsetC = 3;
    const res = normalize(raw, { ...AREA, generalSetting: 'outdoor' });
    expect(res.placement!.outdoor!.temperatureOffset).toEqual({
      direction: 'colder',
      approxC: 3,
    });
  });

  it('asks for sun hours when the spot description has no light information', () => {
    const raw = areaOutdoor();
    at(raw, 'placement', 'outdoor').directSunHours = null;
    const res = normalize(raw, { ...AREA, generalSetting: 'outdoor' });
    expect(res.outcome).toBe('needs_refinement');
    expect(res.placement).toBeNull();
    expect(res.questions[0].targetField).toBe('placement.outdoor.directSunHours');
  });

  it('derives light for an indoor spot, which still has sunlight', () => {
    const res = normalize(
      {
        outcome: 'resolved',
        setting: 'indoor',
        confidence: 'high',
        interpretation: 'A bright south-facing windowsill.',
        assumptions: [],
        conditions: null,
        placement: {
          indoor: {
            windowDistance: 'windowsill',
            directSunHours: 6,
            windowDirection: 'S',
            humidityLevel: 'humid',
            humidityPercent: null,
          },
          outdoor: null,
        },
        questions: [],
      },
      { ...AREA, settingHint: 'indoor' },
    );

    expect(res.outcome).toBe('resolved');
    expect(res.placement!.indoor).toEqual({
      windowDistance: 'windowsill',
      directSunHours: 6,
      windowDirection: 'S',
      humidityOverride: { level: 'humid' },
    });
  });

  it('carries an indoor temperature override for an unheated conservatory', () => {
    // Without this, a cold room inside a heated home could only be expressed as
    // a whole separate general profile.
    const res = normalize(
      {
        outcome: 'resolved',
        setting: 'indoor',
        confidence: 'high',
        interpretation: 'An unheated conservatory with plenty of light.',
        assumptions: [],
        conditions: null,
        placement: {
          indoor: {
            windowDistance: 'within_1m',
            directSunHours: 5,
            windowDirection: 'S',
            humidityLevel: null,
            humidityPercent: null,
            temperatureRegimeOverride: 'unheated',
          },
          outdoor: null,
        },
        questions: [],
      },
      { ...AREA, settingHint: 'indoor' },
    );

    expect(res.outcome).toBe('resolved');
    expect(res.placement!.indoor!.temperatureRegimeOverride).toBe('unheated');
  });

  it('requires both window distance and sun hours for an indoor spot', () => {
    const res = normalize(
      {
        outcome: 'resolved',
        setting: 'indoor',
        confidence: 'low',
        interpretation: 'Somewhere indoors.',
        assumptions: [],
        conditions: null,
        placement: {
          indoor: {
            windowDistance: null,
            directSunHours: 3,
            windowDirection: null,
            humidityLevel: null,
            humidityPercent: null,
          },
          outdoor: null,
        },
        questions: [],
      },
      { ...AREA, settingHint: 'indoor' },
    );
    expect(res.outcome).toBe('needs_refinement');
  });

  it('an incomplete conditions block does not block an area result', () => {
    // For scope 'area' only the placement decides completeness.
    const res = normalize(
      areaOutdoor({
        conditions: {
          regionName: 'Kaszuby',
          hemisphere: null,
          indoor: null,
          outdoor: {
            climateZoneSystem: null,
            climateZone: null,
            winterMinC: null,
            summerMaxC: null,
            windExposure: null,
            soilTexture: null,
            soilPh: null,
            drainage: null,
            floodsSeasonally: null,
            coastal: null,
          },
        },
      }),
      { ...AREA, generalSetting: 'outdoor' },
    );
    expect(res.outcome).toBe('resolved');
    expect(res.conditions).toBeNull();
  });
});

describe('setting resolution', () => {
  const minimalIndoor = {
    outcome: 'resolved',
    setting: null,
    confidence: 'low',
    interpretation: '',
    assumptions: [],
    conditions: null,
    placement: null,
    questions: [],
  };

  it('prefers the model, then the client hint, then the general setting', () => {
    expect(normalize({ ...minimalIndoor, setting: 'indoor' }, GENERAL).setting).toBe('indoor');
    expect(normalize(minimalIndoor, { ...GENERAL, settingHint: 'indoor' }).setting).toBe('indoor');
    expect(normalize(minimalIndoor, { ...AREA, generalSetting: 'indoor' }).setting).toBe('indoor');
  });

  it('falls back to outdoor when nothing is known', () => {
    expect(normalize(minimalIndoor, GENERAL).setting).toBe('outdoor');
  });
});

describe('refinement questions', () => {
  function withQuestions(questions: unknown[]) {
    return normalize(
      {
        outcome: 'needs_refinement',
        setting: 'outdoor',
        confidence: 'low',
        interpretation: 'Not enough to go on.',
        assumptions: [],
        conditions: null,
        placement: null,
        questions,
      },
      GENERAL,
    );
  }

  it(`caps questions at ${MAX_QUESTIONS} so onboarding stays bearable`, () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      id: `q${i}`,
      question: `Question ${i}?`,
      why: null,
      answerType: 'text',
      options: [],
      targetField: 'conditions.outdoor.climateZone',
    }));
    expect(withQuestions(many).questions).toHaveLength(MAX_QUESTIONS);
  });

  it('keeps options for a choice question and strips them from free text', () => {
    const res = withQuestions([
      {
        id: 'wind',
        question: 'How windy is it?',
        why: 'Wind dries plants out.',
        answerType: 'single_choice',
        options: [
          { value: 'sheltered', label: 'Sheltered' },
          { value: 'normal', label: 'Normal' },
          { value: 'windy', label: 'Windy' },
        ],
        targetField: 'conditions.outdoor.windExposure',
      },
      {
        id: 'region',
        question: 'Where do you live?',
        why: null,
        // Options are meaningless for free text and would render as a dead UI.
        answerType: 'text',
        options: [{ value: 'x', label: 'X' }],
        targetField: 'conditions.outdoor.climateZone',
      },
    ]);

    expect(res.questions[0].options).toHaveLength(3);
    expect(res.questions[1].options).toEqual([]);
  });

  it('drops a choice question with too few usable options', () => {
    const res = withQuestions([
      {
        id: 'bad',
        question: 'Pick one?',
        why: null,
        answerType: 'single_choice',
        options: [{ value: 'only', label: 'Only' }],
        targetField: 'conditions.outdoor.windExposure',
      },
    ]);
    // Dropped, then replaced by the fallback so the flow never dead-ends.
    expect(res.questions).toHaveLength(1);
    expect(res.questions[0].id).toBe('region');
  });

  it('de-duplicates question ids and skips blank questions', () => {
    const res = withQuestions([
      { id: 'a', question: 'First?', why: null, answerType: 'text', options: [], targetField: 'x' },
      { id: 'a', question: 'Dup?', why: null, answerType: 'text', options: [], targetField: 'x' },
      { id: 'b', question: '   ', why: null, answerType: 'text', options: [], targetField: 'x' },
    ]);
    expect(res.questions).toHaveLength(1);
    expect(res.questions[0].question).toBe('First?');
  });

  it('synthesizes a fallback question rather than dead-ending the client', () => {
    const res = withQuestions([]);
    expect(res.questions).toHaveLength(1);
    expect(res.questions[0].targetField).toBe('conditions.outdoor.climateZone');
    expect(res.questions[0].answerType).toBe('text');
  });

  it('flags whether question text is localized, so clients know when to substitute', () => {
    // From the model → localized; the server's English fallback → not.
    const fromModel = withQuestions([
      {
        id: 'region',
        question: 'W jakim regionie mieszkasz?',
        why: null,
        answerType: 'text',
        options: [],
        targetField: 'conditions.outdoor.climateZone',
      },
    ]);
    expect(fromModel.questions[0].localized).toBe(true);

    expect(withQuestions([]).questions[0].localized).toBe(false);
  });

  it('tolerates junk input', () => {
    expect(normalize(null, GENERAL).outcome).toBe('needs_refinement');
    expect(normalize({ questions: 'nope' }, GENERAL).questions).toHaveLength(1);
    expect(normalize(undefined, GENERAL).confidence).toBe('medium');
  });
});

describe('value hygiene', () => {
  it('clamps out-of-range temperatures and drops unknown enum values', () => {
    const res = normalize(
      outdoorResolved({
        conditions: {
          regionName: null,
          hemisphere: 'sideways',
          indoor: null,
          outdoor: {
            climateZoneSystem: 'USDA',
            climateZone: '6b',
            winterMinC: -500,
            summerMaxC: 999,
            windExposure: 'windy',
            soilTexture: 'volcanic',
            soilPh: 'basic',
            drainage: 'perfect',
            floodsSeasonally: 'maybe',
            coastal: null,
          },
        },
      }),
      GENERAL,
    );

    const o = res.conditions!.outdoor!;
    expect(o.winterMinC).toBe(-70);
    expect(o.summerMaxC).toBe(60);
    expect(o.soilTexture).toBeUndefined();
    expect(o.soilPh).toBeUndefined();
    expect(o.drainage).toBeUndefined();
    expect(o.floodsSeasonally).toBeUndefined();
    expect(res.conditions!.hemisphere).toBeUndefined();
  });

  it('truncates an over-long climate zone rather than failing validation', () => {
    const raw = outdoorResolved();
    at(raw, 'conditions', 'outdoor').climateZone = 'a-very-long-zone-string';
    const res = normalize(raw, GENERAL);
    expect(res.outcome).toBe('resolved');
    expect(res.conditions!.outdoor!.climateZone.zone).toHaveLength(8);
  });

  it('caps the assumptions list', () => {
    const res = normalize(
      outdoorResolved({ assumptions: Array.from({ length: 20 }, (_, i) => `a${i}`) }),
      GENERAL,
    );
    expect(res.assumptions).toHaveLength(6);
  });
});
