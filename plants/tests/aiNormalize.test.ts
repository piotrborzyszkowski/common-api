/**
 * Tests for the AI trust boundary — the repair layer that protects the client
 * from model output it must never trust.
 *
 * Pure functions; no network, no DynamoDB, no provider.
 */
import {
  CERTAINTY_FLOOR,
  certaintyBand,
  findViolation,
  hardinessApplies,
  matchBand,
  normalizeCandidate,
  normalizeIdentifyResponse,
  normalizePlantProfile,
  normalizeSuggestResponse,
} from '../src/services/aiNormalize';

// ──────────────────────────── Fixtures ────────────────────────────

/** A raw candidate as the model would emit it, before normalisation. */
function rawCandidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    identity: {
      commonName: 'English lavender',
      alsoKnownAs: ['True lavender'],
      botanicalName: 'Lavandula angustifolia',
      genus: 'Lavandula',
      family: 'Lamiaceae',
      cultivar: null,
    },
    certainty: { score: 88, band: 'very_high' },
    match: { score: 88, band: 'excellent' },
    headline: 'Aromatic shrub for hot, dry spots.',
    difficulty: 'Easy',
    plantType: 'shrub',
    lifecycle: 'perennial',
    foliageRetention: 'evergreen',
    growthRate: 'moderate',
    spreadHabit: 'clumping',
    size: {
      matureHeightCm: { min: 40, max: 60 },
      matureSpreadCm: { min: 45, max: 70 },
      spreadIndefinite: false,
      yearsToMature: 3,
      supportRequired: false,
      plantingSpacingCm: 45,
    },
    sun: {
      outdoor: 'full_sun',
      indoor: null,
      minDirectHours: 6,
      maxDirectHours: null,
      toleratesMiddaySun: true,
      note: null,
    },
    soil: {
      texturesTolerated: ['sandy', 'loam'],
      drainageTolerated: ['free_draining'],
      phTolerated: ['neutral', 'alkaline'],
      phPreferred: 'alkaline',
    },
    wateringNeed: 'low',
    safety: {
      toxicToCats: false,
      toxicToDogs: false,
      toxicToHumans: false,
      thorny: false,
      notes: null,
    },
    hardiness: {
      survivesWinterOutdoors: true,
      hardyToZone: '5b',
      borderline: false,
      needsCover: false,
      coverMethod: null,
      canOverwinterIndoors: null,
      overwintering: null,
    },
    potSuitable: true,
    disambiguation: null,
    ...overrides,
  };
}

const outdoorCtx = { setting: 'outdoor' as const, scoreKind: 'match' as const };
const identifyCtx = { setting: 'outdoor' as const, scoreKind: 'certainty' as const };

// ──────────────────────────── Score bands ────────────────────────────

describe('score bands are derived, never taken from the model', () => {
  it('maps certainty scores to bands at the documented thresholds', () => {
    expect(certaintyBand(100)).toBe('very_high');
    expect(certaintyBand(85)).toBe('very_high');
    expect(certaintyBand(84)).toBe('high');
    expect(certaintyBand(65)).toBe('high');
    expect(certaintyBand(64)).toBe('medium');
    expect(certaintyBand(0)).toBe('medium');
  });

  it('maps match scores to bands at the documented thresholds', () => {
    expect(matchBand(95)).toBe('excellent');
    expect(matchBand(80)).toBe('excellent');
    expect(matchBand(79)).toBe('good');
    expect(matchBand(55)).toBe('good');
    expect(matchBand(54)).toBe('fair');
  });

  it('overrides a band that contradicts its score', () => {
    const c = normalizeCandidate(
      rawCandidate({ match: { score: 20, band: 'excellent' } }),
      outdoorCtx,
    );
    expect(c.match).toEqual({ score: 20, band: 'fair' });
  });

  it('clamps scores into 0-100 integers', () => {
    expect(normalizeCandidate(rawCandidate({ match: { score: 140 } }), outdoorCtx).match!.score)
      .toBe(100);
    expect(normalizeCandidate(rawCandidate({ match: { score: -5 } }), outdoorCtx).match!.score)
      .toBe(0);
    expect(normalizeCandidate(rawCandidate({ match: { score: 66.6 } }), outdoorCtx).match!.score)
      .toBe(67);
  });

  it('populates only the score field belonging to the endpoint', () => {
    const suggested = normalizeCandidate(rawCandidate(), outdoorCtx);
    expect(suggested.match).not.toBeNull();
    expect(suggested.certainty).toBeNull();

    const identified = normalizeCandidate(rawCandidate(), identifyCtx);
    expect(identified.certainty).not.toBeNull();
    expect(identified.match).toBeNull();
  });

  it('keeps disambiguation only for identify', () => {
    const raw = rawCandidate({ disambiguation: 'Photograph the flower head.' });
    expect(normalizeCandidate(raw, identifyCtx).disambiguation).toBe('Photograph the flower head.');
    expect(normalizeCandidate(raw, outdoorCtx).disambiguation).toBeNull();
  });
});

// ──────────────────────────── Identity ────────────────────────────

describe('identity normalisation', () => {
  it('derives a missing genus from the binomial', () => {
    const c = normalizeCandidate(
      rawCandidate({ identity: { ...(rawCandidate().identity as object), genus: '' } }),
      outdoorCtx,
    );
    expect(c.identity.genus).toBe('Lavandula');
  });

  it('removes the primary name from alsoKnownAs', () => {
    const c = normalizeCandidate(
      rawCandidate({
        identity: {
          ...(rawCandidate().identity as object),
          commonName: 'Lavender',
          alsoKnownAs: ['lavender', 'True lavender'],
        },
      }),
      outdoorCtx,
    );
    expect(c.identity.alsoKnownAs).toEqual(['True lavender']);
  });

  it('falls back to the botanical name when no common name is given', () => {
    const c = normalizeCandidate(
      rawCandidate({ identity: { ...(rawCandidate().identity as object), commonName: '' } }),
      outdoorCtx,
    );
    expect(c.identity.commonName).toBe('Lavandula angustifolia');
  });

  it('sentence-cases a lowercase commonName rather than trusting the model', () => {
    const c = normalizeCandidate(
      rawCandidate({
        identity: { ...(rawCandidate().identity as object), commonName: 'ice plant' },
      }),
      outdoorCtx,
    );
    expect(c.identity.commonName).toBe('Ice plant');
  });

  it('does not double-capitalize or otherwise disturb an already-correct name', () => {
    const c = normalizeCandidate(rawCandidate(), outdoorCtx); // 'English lavender'
    expect(c.identity.commonName).toBe('English lavender');
  });

  it('sentence-cases alsoKnownAs entries for display consistency', () => {
    const c = normalizeCandidate(
      rawCandidate({
        identity: {
          ...(rawCandidate().identity as object),
          commonName: 'Ice plant',
          alsoKnownAs: ['pigface', 'noon flower'],
        },
      }),
      outdoorCtx,
    );
    expect(c.identity.alsoKnownAs).toEqual(['Pigface', 'Noon flower']);
  });

  it('dedupes alsoKnownAs against the primary name regardless of casing', () => {
    const c = normalizeCandidate(
      rawCandidate({
        identity: {
          ...(rawCandidate().identity as object),
          commonName: 'ice plant',
          alsoKnownAs: ['Ice Plant', 'pigface'],
        },
      }),
      outdoorCtx,
    );
    expect(c.identity.commonName).toBe('Ice plant');
    expect(c.identity.alsoKnownAs).toEqual(['Pigface']);
  });
});

// ──────────────────────────── Size ────────────────────────────

describe('size normalisation', () => {
  it('swaps inverted ranges', () => {
    const c = normalizeCandidate(
      rawCandidate({
        size: {
          ...(rawCandidate().size as object),
          matureHeightCm: { min: 200, max: 50 },
        },
      }),
      outdoorCtx,
    );
    expect(c.size.matureHeightCm).toEqual({ min: 50, max: 200 });
  });

  it('nulls a non-numeric yearsToMature rather than inventing one', () => {
    const c = normalizeCandidate(
      rawCandidate({ size: { ...(rawCandidate().size as object), yearsToMature: 'about three' } }),
      outdoorCtx,
    );
    expect(c.size.yearsToMature).toBeNull();
  });

  it('preserves spreadIndefinite', () => {
    const c = normalizeCandidate(
      rawCandidate({ size: { ...(rawCandidate().size as object), spreadIndefinite: true } }),
      outdoorCtx,
    );
    expect(c.size.spreadIndefinite).toBe(true);
  });
});

// ──────────────────────────── Sun ────────────────────────────

describe('sun normalisation is setting-conditional', () => {
  it('nulls the indoor scale outdoors and vice versa', () => {
    const raw = rawCandidate({
      sun: { ...(rawCandidate().sun as object), outdoor: 'full_sun', indoor: 'low_light' },
    });
    const outdoors = normalizeCandidate(raw, outdoorCtx);
    expect(outdoors.sun.outdoor).toBe('full_sun');
    expect(outdoors.sun.indoor).toBeNull();

    const indoors = normalizeCandidate(raw, { setting: 'indoor', scoreKind: 'match' });
    expect(indoors.sun.indoor).toBe('low_light');
    expect(indoors.sun.outdoor).toBeNull();
  });

  it('widens a maximum that sits below the minimum', () => {
    const c = normalizeCandidate(
      rawCandidate({
        sun: { ...(rawCandidate().sun as object), minDirectHours: 8, maxDirectHours: 2 },
      }),
      outdoorCtx,
    );
    expect(c.sun.maxDirectHours).toBeGreaterThanOrEqual(c.sun.minDirectHours);
  });
});

// ──────────────────────────── Soil ────────────────────────────

describe('soil normalisation', () => {
  it('drops unknown enum members and de-duplicates', () => {
    const c = normalizeCandidate(
      rawCandidate({
        soil: {
          ...(rawCandidate().soil as object),
          texturesTolerated: ['sandy', 'moon_dust', 'sandy', 'clay'],
        },
      }),
      outdoorCtx,
    );
    expect(c.soil.texturesTolerated).toEqual(['sandy', 'clay']);
  });

  it('falls back to a sane default rather than an empty list', () => {
    const c = normalizeCandidate(
      rawCandidate({
        soil: { ...(rawCandidate().soil as object), texturesTolerated: ['nonsense'] },
      }),
      outdoorCtx,
    );
    expect(c.soil.texturesTolerated).toEqual(['loam']);
  });

  it('forces phPreferred into the tolerated set', () => {
    const c = normalizeCandidate(
      rawCandidate({
        soil: {
          ...(rawCandidate().soil as object),
          phTolerated: ['acidic'],
          phPreferred: 'alkaline',
        },
      }),
      outdoorCtx,
    );
    // Otherwise an "acid-only" plant could claim to prefer lime.
    expect(c.soil.phTolerated).toEqual(['acidic']);
    expect(c.soil.phPreferred).toBe('acidic');
  });
});

// ──────────────────────── Hardiness / lifecycle ───────────────────────

describe('hardiness is gated on setting AND lifecycle', () => {
  it('applies only to outdoor perennials', () => {
    expect(hardinessApplies('outdoor', 'perennial')).toBe(true);
    expect(hardinessApplies('outdoor', 'annual')).toBe(false);
    expect(hardinessApplies('outdoor', 'biennial')).toBe(false);
    expect(hardinessApplies('indoor', 'perennial')).toBe(false);
    expect(hardinessApplies(undefined, 'perennial')).toBe(false);
  });

  it('nulls hardiness for an annual, where winter survival is meaningless', () => {
    const c = normalizeCandidate(rawCandidate({ lifecycle: 'annual' }), outdoorCtx);
    expect(c.hardiness).toBeNull();
  });

  it('nulls hardiness indoors', () => {
    const c = normalizeCandidate(rawCandidate(), { setting: 'indoor', scoreKind: 'match' });
    expect(c.hardiness).toBeNull();
  });

  it('keeps hardiness for an outdoor perennial', () => {
    const c = normalizeCandidate(rawCandidate(), outdoorCtx);
    expect(c.hardiness).toEqual({
      survivesWinterOutdoors: true,
      hardyToZone: '5b',
      borderline: false,
    });
  });

  it('returns null rather than guessing an unreadable verdict', () => {
    const c = normalizeCandidate(
      rawCandidate({ hardiness: { survivesWinterOutdoors: 'maybe' } }),
      outdoorCtx,
    );
    expect(c.hardiness).toBeNull();
  });
});

// ──────────────────────────── Safety ────────────────────────────

describe('safety normalisation', () => {
  it('clears notes on a harmless plant', () => {
    const c = normalizeCandidate(
      rawCandidate({
        safety: {
          toxicToCats: false,
          toxicToDogs: false,
          toxicToHumans: false,
          thorny: false,
          notes: 'Dangling warning that must not reach the UI.',
        },
      }),
      outdoorCtx,
    );
    expect(c.safety.notes).toBeNull();
  });

  it('keeps notes when a hazard flag is set, including thorns alone', () => {
    const c = normalizeCandidate(
      rawCandidate({
        safety: {
          toxicToCats: false,
          toxicToDogs: false,
          toxicToHumans: false,
          thorny: true,
          notes: 'Sharp prickles.',
        },
      }),
      outdoorCtx,
    );
    expect(c.safety.notes).toBe('Sharp prickles.');
  });
});

// ──────────────────────── Hard constraint filtering ──────────────────────

describe('findViolation', () => {
  const base = () => normalizeCandidate(rawCandidate(), outdoorCtx);

  it('returns null with no constraints', () => {
    expect(findViolation(base(), undefined)).toBeNull();
    expect(findViolation(base(), {})).toBeNull();
  });

  it('catches pet and child safety separately', () => {
    const toxic = normalizeCandidate(
      rawCandidate({
        safety: { toxicToCats: true, toxicToDogs: false, toxicToHumans: false, thorny: false, notes: 'x' },
      }),
      outdoorCtx,
    );
    expect(findViolation(toxic, { petSafeRequired: true })).toBe('petSafeRequired');
    expect(findViolation(toxic, { childSafeRequired: true })).toBeNull();

    const thorny = normalizeCandidate(
      rawCandidate({
        safety: { toxicToCats: false, toxicToDogs: false, toxicToHumans: false, thorny: true, notes: 'x' },
      }),
      outdoorCtx,
    );
    expect(findViolation(thorny, { childSafeRequired: true })).toBe('childSafeRequired');
    expect(findViolation(thorny, { petSafeRequired: true })).toBeNull();
  });

  it('catches potOnly, evergreenRequired and excludeRunners', () => {
    const noPot = normalizeCandidate(rawCandidate({ potSuitable: false }), outdoorCtx);
    expect(findViolation(noPot, { potOnly: true })).toBe('potOnly');

    const deciduous = normalizeCandidate(
      rawCandidate({ foliageRetention: 'deciduous' }),
      outdoorCtx,
    );
    expect(findViolation(deciduous, { evergreenRequired: true })).toBe('evergreenRequired');
    // semi_evergreen is close enough to satisfy the requirement.
    const semi = normalizeCandidate(rawCandidate({ foliageRetention: 'semi_evergreen' }), outdoorCtx);
    expect(findViolation(semi, { evergreenRequired: true })).toBeNull();

    const runner = normalizeCandidate(rawCandidate({ spreadHabit: 'runner' }), outdoorCtx);
    expect(findViolation(runner, { excludeRunners: true })).toBe('excludeRunners');
  });

  it('catches a tender plant when winter survival is required', () => {
    const tender = normalizeCandidate(
      rawCandidate({
        hardiness: { survivesWinterOutdoors: false, hardyToZone: '10a', borderline: false },
      }),
      outdoorCtx,
    );
    expect(findViolation(tender, { mustSurviveWinterOutdoors: true })).toBe(
      'mustSurviveWinterOutdoors',
    );
  });

  it('never drops on unknown hardiness — absence is not proof', () => {
    const unknown = normalizeCandidate(rawCandidate({ hardiness: null }), outdoorCtx);
    expect(findViolation(unknown, { mustSurviveWinterOutdoors: true })).toBeNull();
  });

  it('enforces maxHeightCm against the range minimum', () => {
    const tall = normalizeCandidate(
      rawCandidate({
        size: { ...(rawCandidate().size as object), matureHeightCm: { min: 300, max: 500 } },
      }),
      outdoorCtx,
    );
    expect(findViolation(tall, { maxHeightCm: 150 })).toBe('maxHeightCm');

    // Straddles the limit — potentially prunable, so the safety net leaves it to
    // the prompt rather than excluding it.
    const straddling = normalizeCandidate(
      rawCandidate({
        size: { ...(rawCandidate().size as object), matureHeightCm: { min: 100, max: 300 } },
      }),
      outdoorCtx,
    );
    expect(findViolation(straddling, { maxHeightCm: 150 })).toBeNull();
  });

  it('treats unbounded spread as violating any spread cap', () => {
    const creeper = normalizeCandidate(
      rawCandidate({ size: { ...(rawCandidate().size as object), spreadIndefinite: true } }),
      outdoorCtx,
    );
    expect(findViolation(creeper, { maxSpreadCm: 100 })).toBe('maxSpreadCm');
  });
});

// ──────────────────────── Identify response ────────────────────────

describe('normalizeIdentifyResponse', () => {
  it('stamps schemaVersion 4', () => {
    const { response } = normalizeIdentifyResponse({ outcome: 'identified', candidates: [] });
    expect(response.schemaVersion).toBe(4);
  });

  it('sorts by certainty descending', () => {
    const { response } = normalizeIdentifyResponse({
      outcome: 'identified',
      candidates: [
        rawCandidate({ certainty: { score: 55 }, identity: { commonName: 'mid', botanicalName: 'A mid', genus: 'A', family: 'F', alsoKnownAs: [], cultivar: null } }),
        rawCandidate({ certainty: { score: 92 }, identity: { commonName: 'high', botanicalName: 'B high', genus: 'B', family: 'F', alsoKnownAs: [], cultivar: null } }),
      ],
    });
    // Sentence-cased by normalizeIdentity — see the dedicated capitalization tests.
    expect(response.candidates.map((c) => c.identity.commonName)).toEqual(['High', 'Mid']);
  });

  it(`drops candidates below the certainty floor of ${CERTAINTY_FLOOR}`, () => {
    const { response, stats } = normalizeIdentifyResponse({
      outcome: 'identified',
      candidates: [
        rawCandidate({ certainty: { score: 80 } }),
        rawCandidate({
          certainty: { score: 20 },
          identity: { commonName: 'weak', botanicalName: 'Z weak', genus: 'Z', family: 'F', alsoKnownAs: [], cultivar: null },
        }),
      ],
    });
    expect(response.candidates).toHaveLength(1);
    expect(stats.droppedBelowCertaintyFloor).toBe(1);
    expect(response.candidates[0].certainty!.score).toBe(80);
  });

  it('reports "uncertain" with guidance when nothing clears the floor', () => {
    const { response } = normalizeIdentifyResponse({
      outcome: 'identified',
      candidates: [rawCandidate({ certainty: { score: 10 } })],
      guidance: null,
    });
    expect(response.outcome).toBe('uncertain');
    expect(response.candidates).toEqual([]);
    expect(response.guidance).toContain('photo');
  });

  it('preserves no_plant_detected', () => {
    const { response } = normalizeIdentifyResponse({
      outcome: 'no_plant_detected',
      candidates: [],
      guidance: 'That looks like a coffee mug.',
    });
    expect(response.outcome).toBe('no_plant_detected');
    expect(response.guidance).toBe('That looks like a coffee mug.');
  });

  it('does NOT cap by genus — two species of one genus are real answers', () => {
    const { response } = normalizeIdentifyResponse({
      outcome: 'identified',
      candidates: [
        rawCandidate({ certainty: { score: 80 } }),
        rawCandidate({
          certainty: { score: 70 },
          identity: {
            commonName: 'French lavender',
            alsoKnownAs: [],
            botanicalName: 'Lavandula stoechas',
            genus: 'Lavandula',
            family: 'Lamiaceae',
            cultivar: null,
          },
        }),
      ],
    });
    expect(response.candidates).toHaveLength(2);
  });

  it('tolerates junk input', () => {
    expect(normalizeIdentifyResponse(null).response.outcome).toBe('uncertain');
    expect(normalizeIdentifyResponse({ candidates: 'nope' }).response.candidates).toEqual([]);
  });
});

// ──────────────────────── Suggest response ────────────────────────

describe('normalizeSuggestResponse', () => {
  it('sorts by match, filters violators and reports why', () => {
    const { response, stats } = normalizeSuggestResponse(
      {
        outcome: 'ok',
        candidates: [
          rawCandidate({
            match: { score: 90 },
            safety: { toxicToCats: true, toxicToDogs: true, toxicToHumans: false, thorny: false, notes: 'x' },
          }),
        ],
      },
      'outdoor',
      { petSafeRequired: true },
    );

    expect(response.outcome).toBe('no_matches');
    expect(response.candidates).toEqual([]);
    expect(stats.droppedByConstraint).toBe(1);
    expect(response.guidance).toContain('cats and dogs');
  });

  it('caps by genus so the list cannot be variations on one plant', () => {
    const { response, stats } = normalizeSuggestResponse(
      {
        outcome: 'ok',
        candidates: [
          rawCandidate({ match: { score: 90 } }),
          rawCandidate({
            match: { score: 85 },
            identity: {
              commonName: 'French lavender',
              alsoKnownAs: [],
              botanicalName: 'Lavandula stoechas',
              genus: 'Lavandula',
              family: 'Lamiaceae',
              cultivar: null,
            },
          }),
        ],
      },
      'outdoor',
    );
    expect(response.candidates).toHaveLength(1);
    expect(stats.droppedAsDuplicate).toBe(1);
  });

  it('returns ok with candidates when nothing is filtered', () => {
    const { response } = normalizeSuggestResponse(
      { outcome: 'ok', candidates: [rawCandidate({ match: { score: 90 } })] },
      'outdoor',
    );
    expect(response.outcome).toBe('ok');
    expect(response.candidates).toHaveLength(1);
    expect(response.candidates[0].match!.band).toBe('excellent');
  });
});

// ──────────────────────── Plant profile ────────────────────────

describe('normalizePlantProfile', () => {
  function rawProfile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      identity: rawCandidate().identity,
      summary: 'A compact evergreen shrub.',
      difficulty: 'Easy',
      plantType: 'shrub',
      lifecycle: 'perennial',
      foliageRetention: 'evergreen',
      growthRate: 'moderate',
      spreadHabit: 'clumping',
      size: rawCandidate().size,
      sun: rawCandidate().sun,
      soil: {
        ...(rawCandidate().soil as object),
        moisturePreferred: 'dry',
        waterloggingTolerance: 'none',
        phRange: { min: 6.5, max: 8 },
        pottingMix: 'standard',
        amendment: 'Add grit.',
      },
      watering: {
        need: 'low',
        patternType: 'EVERY_N_DAYS',
        everyNDays: 14,
        timesPerWeek: null,
        winterFactor: 3,
        amount: 'moderate',
        method: 'soak_and_dry',
        checkBeforeWatering: 'Let it dry out.',
        establishmentWeeks: 12,
        rainfallSufficientWhenEstablished: true,
      },
      humidity: { preferred: 'dry', toleratesDryAir: true, boost: 'pebble_tray' },
      temperature: { idealMinC: 10, idealMaxC: 30, survivalMinC: -18 },
      safety: rawCandidate().safety,
      exposure: { windTolerance: 'exposure_tolerant', saltTolerance: true },
      container: {
        potSuitable: true,
        minPot: { diameterCm: 30, depthCm: 30, volumeL: 20 },
        frostProofPotNeeded: true,
        repotEveryYears: 3,
        notes: 'Terracotta is ideal.',
      },
      hardiness: rawCandidate().hardiness,
      flowering: { seasons: ['summer'], colors: ['purple'], fragrant: true },
      pruning: { seasons: ['summer'], note: 'Trim after flowering.' },
      plantingSeasons: ['spring', 'autumn'],
      edible: { parts: ['flowers'], harvestSeasons: ['summer'] },
      wildlifeValue: ['pollinators', 'butterflies'],
      companionNotes: 'Good with roses.',
      commonProblems: ['Root rot in wet winters'],
      ...overrides,
    };
  }

  it('accepts the response either wrapped in `profile` or bare', () => {
    expect(normalizePlantProfile({ profile: rawProfile() }, 'outdoor').summary).toBe(
      'A compact evergreen shrub.',
    );
    expect(normalizePlantProfile(rawProfile(), 'outdoor').summary).toBe(
      'A compact evergreen shrub.',
    );
  });

  it('clamps the watering cadence and nulls the unused field', () => {
    const p = normalizePlantProfile(
      {
        profile: rawProfile({
          watering: {
            ...(rawProfile().watering as object),
            patternType: 'TIMES_PER_WEEK',
            timesPerWeek: 99,
            everyNDays: 5,
          },
        }),
      },
      'outdoor',
    );
    expect(p.watering.timesPerWeek).toBe(7);
    expect(p.watering.everyNDays).toBeNull();
  });

  it('clamps winterFactor into 0-4', () => {
    const p = normalizePlantProfile(
      { profile: rawProfile({ watering: { ...(rawProfile().watering as object), winterFactor: 99 } }) },
      'outdoor',
    );
    expect(p.watering.winterFactor).toBe(4);
  });

  it('keeps the survival floor at or below the ideal minimum', () => {
    const p = normalizePlantProfile(
      { profile: rawProfile({ temperature: { idealMinC: 10, idealMaxC: 25, survivalMinC: 18 } }) },
      'outdoor',
    );
    expect(p.temperature.survivalMinC).toBeLessThanOrEqual(p.temperature.idealMinC);
  });

  it('nulls the humidity boost outdoors but keeps it indoors', () => {
    expect(normalizePlantProfile({ profile: rawProfile() }, 'outdoor').humidity.boost).toBeNull();
    expect(normalizePlantProfile({ profile: rawProfile() }, 'indoor').humidity.boost).toBe(
      'pebble_tray',
    );
  });

  it('nulls frostProofPotNeeded indoors but keeps the pot sizing', () => {
    const indoors = normalizePlantProfile({ profile: rawProfile() }, 'indoor');
    expect(indoors.container.frostProofPotNeeded).toBeNull();
    // Pot sizing matters MORE indoors — every houseplant is potted.
    expect(indoors.container.minPot).not.toBeNull();
  });

  it('drops pot details when the plant is not pot-suitable', () => {
    const p = normalizePlantProfile(
      {
        profile: rawProfile({
          container: { ...(rawProfile().container as object), potSuitable: false },
        }),
      },
      'outdoor',
    );
    expect(p.container.minPot).toBeNull();
    expect(p.container.frostProofPotNeeded).toBeNull();
    expect(p.container.repotEveryYears).toBeNull();
  });

  it('repairs the winter branch: survives means no overwintering fields', () => {
    const p = normalizePlantProfile(
      {
        profile: rawProfile({
          hardiness: {
            survivesWinterOutdoors: true,
            hardyToZone: '5b',
            borderline: false,
            needsCover: true,
            coverMethod: 'mulch',
            canOverwinterIndoors: true,
            overwintering: { minTempC: 5, maxTempC: 10, light: 'dark_ok', notes: 'x' },
          },
        }),
      },
      'outdoor',
    );
    expect(p.hardiness!.needsCover).toBe(true);
    expect(p.hardiness!.coverMethod).toBe('mulch');
    expect(p.hardiness!.canOverwinterIndoors).toBeNull();
    expect(p.hardiness!.overwintering).toBeNull();
  });

  it('repairs the winter branch: not surviving means no cover fields', () => {
    const p = normalizePlantProfile(
      {
        profile: rawProfile({
          hardiness: {
            survivesWinterOutdoors: false,
            hardyToZone: '10a',
            borderline: false,
            needsCover: true,
            coverMethod: 'fleece_wrap',
            canOverwinterIndoors: true,
            overwintering: { minTempC: 8, maxTempC: 15, light: 'bright', notes: 'Keep dry.' },
          },
        }),
      },
      'outdoor',
    );
    expect(p.hardiness!.needsCover).toBeNull();
    expect(p.hardiness!.coverMethod).toBeNull();
    expect(p.hardiness!.canOverwinterIndoors).toBe(true);
    expect(p.hardiness!.overwintering!.notes).toBe('Keep dry.');
  });

  it('forces cover when hardiness is borderline', () => {
    const p = normalizePlantProfile(
      {
        profile: rawProfile({
          hardiness: {
            survivesWinterOutdoors: true,
            hardyToZone: '7a',
            borderline: true,
            needsCover: false,
            coverMethod: null,
            canOverwinterIndoors: null,
            overwintering: null,
          },
        }),
      },
      'outdoor',
    );
    expect(p.hardiness!.needsCover).toBe(true);
  });

  it('nulls hardiness for an annual even outdoors', () => {
    const p = normalizePlantProfile({ profile: rawProfile({ lifecycle: 'annual' }) }, 'outdoor');
    expect(p.hardiness).toBeNull();
  });

  it('adds waterlogged drainage when the plant tolerates waterlogging', () => {
    const p = normalizePlantProfile(
      {
        profile: rawProfile({
          soil: {
            ...(rawProfile().soil as object),
            drainageTolerated: ['average'],
            waterloggingTolerance: 'tolerant',
          },
        }),
      },
      'outdoor',
    );
    expect(p.soil.drainageTolerated).toContain('waterlogged');
  });

  it('nulls empty optional blocks instead of returning hollow objects', () => {
    const p = normalizePlantProfile(
      {
        profile: rawProfile({
          flowering: { seasons: [], colors: [], fragrant: false },
          pruning: { seasons: [], note: '' },
          edible: { parts: [], harvestSeasons: [] },
        }),
      },
      'outdoor',
    );
    expect(p.flowering).toBeNull();
    expect(p.pruning).toBeNull();
    expect(p.edible).toBeNull();
  });

  it('caps commonProblems and filters unknown wildlife values', () => {
    const p = normalizePlantProfile(
      {
        profile: rawProfile({
          commonProblems: ['a', 'b', 'c', 'd', 'e', 'f'],
          wildlifeValue: ['pollinators', 'dragons'],
        }),
      },
      'outdoor',
    );
    expect(p.commonProblems).toHaveLength(4);
    expect(p.wildlifeValue).toEqual(['pollinators']);
  });
});
