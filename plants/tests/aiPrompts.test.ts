/**
 * Prompt-rendering tests.
 *
 * A field that validates cleanly but never reaches the model is worse than no
 * field at all: the client believes it was heard. These tests assert the other
 * half of the contract — that the site facts a user supplies are actually
 * rendered into the user message, and that the spot layer is labelled as
 * overriding the general layer rather than merely repeated.
 */
import {
  buildConditionsLines,
  buildPlacementLines,
  INTERPRET_LOCATION_SYSTEM_PROMPT,
  SUGGEST_SYSTEM_PROMPT,
} from '../src/llm/prompts';
import { LocalConditions, SuggestPlacement } from '../src/llm/types';

const OUTDOOR: LocalConditions = {
  setting: 'outdoor',
  outdoor: {
    climateZone: { system: 'USDA', zone: '7b' },
    windExposure: 'windy',
    soilTexture: 'clay',
    soilPh: 'alkaline',
    drainage: 'slow',
    slope: 'flat',
  },
};

describe('buildConditionsLines — terrain and soil', () => {
  it('renders the general terrain in words, not as a bare enum value', () => {
    const lines = buildConditionsLines(OUTDOOR);
    expect(lines).toContain('Terrain: flat, level ground');
    expect(lines).toContain('Soil texture: clay');
    expect(lines).toContain('Soil pH: alkaline');
    expect(lines).toContain('Drainage: slow');
  });

  it('spells out each slope value', () => {
    const render = (slope: 'flat' | 'gentle' | 'steep') =>
      buildConditionsLines({
        ...OUTDOOR,
        outdoor: { ...OUTDOOR.outdoor!, slope },
      }).find((l) => l.startsWith('Terrain:'));

    expect(render('gentle')).toBe('Terrain: gentle slope');
    expect(render('steep')).toBe('Terrain: steep slope');
  });

  it('omits terrain entirely when unknown — absent must not read as flat', () => {
    const { slope, ...rest } = OUTDOOR.outdoor!;
    const lines = buildConditionsLines({ ...OUTDOOR, outdoor: rest });
    expect(lines.some((l) => l.startsWith('Terrain:'))).toBe(false);
  });

  it('never renders terrain or soil for an indoor home', () => {
    const lines = buildConditionsLines({
      setting: 'indoor',
      indoor: { humidity: { level: 'dry' } },
    });
    expect(lines.join('\n')).not.toMatch(/Terrain|Soil/);
  });
});

describe('buildPlacementLines — spot-level terrain and soil', () => {
  const spot: SuggestPlacement = {
    outdoor: {
      directSunHours: 6,
      slopeOverride: 'steep',
      soilTextureOverride: 'sandy',
      soilPhOverride: 'acidic',
      drainageOverride: 'free_draining',
    },
  };

  it('labels every spot value as overriding the general one', () => {
    const lines = buildPlacementLines(spot);
    expect(lines).toContain('Spot terrain (overrides general): steep slope');
    expect(lines).toContain('Spot soil texture (overrides general): sandy');
    expect(lines).toContain('Spot soil pH (overrides general): acidic');
    expect(lines).toContain('Spot drainage (overrides general): free_draining');
  });

  it('drops a spot pH of "unknown" rather than telling the model "unknown"', () => {
    const lines = buildPlacementLines({
      outdoor: { directSunHours: 6, soilPhOverride: 'unknown' },
    });
    expect(lines.some((l) => l.includes('soil pH'))).toBe(false);
  });

  it('renders nothing extra for an indoor spot', () => {
    const lines = buildPlacementLines({
      indoor: { windowDistance: 'windowsill', directSunHours: 4 },
    });
    expect(lines.join('\n')).not.toMatch(/terrain|soil/i);
  });
});

describe('system prompts carry the terrain semantics', () => {
  it('tells the recommender what slope changes', () => {
    expect(SUGGEST_SYSTEM_PROMPT).toContain('Terrain changes the site');
    // The two failure modes the field exists to prevent.
    expect(SUGGEST_SYSTEM_PROMPT).toMatch(/erodes/);
    expect(SUGGEST_SYSTEM_PROMPT).toMatch(/winter[- ]wet/i);
    // An explicit drainage value must beat what the slope implies.
    expect(SUGGEST_SYSTEM_PROMPT).toContain('Never let terrain override an explicitly stated');
  });

  it('tells the interpreter to derive slope, and never to default it to flat', () => {
    expect(INTERPRET_LOCATION_SYSTEM_PROMPT).toContain('Do NOT default to "flat"');
    expect(INTERPRET_LOCATION_SYSTEM_PROMPT).toContain('slopeOverride');
    // Terrain is optional, so it must stay off the question list.
    expect(INTERPRET_LOCATION_SYSTEM_PROMPT).toContain(
      'Never ask about anything optional (soil, pH, drainage, slope/terrain',
    );
  });
});
