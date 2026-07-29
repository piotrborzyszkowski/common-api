/**
 * Tests for taxonomic normalisation and near-duplicate collapsing.
 *
 * The headline case is real: a suggest call returned "Ice plant", "Trailing ice
 * plant" and "Pigface / noon flower" as three separate recommendations. They are
 * one choice to a gardener, and they are spread across three genera, so nothing
 * short of family + form catches them.
 */
import {
  dedupeCandidates,
  normalizeBotanicalName,
  normalizeFamily,
  normalizeGenus,
} from '../src/llm/taxonomy';
import { CandidateSummary } from '../src/llm/types';

function candidate(
  commonName: string,
  botanicalName: string,
  overrides: Partial<CandidateSummary> = {},
): CandidateSummary {
  const [genus] = botanicalName.split(' ');
  return {
    identity: {
      commonName,
      alsoKnownAs: [],
      botanicalName,
      genus,
      family: 'Aizoaceae',
      cultivar: null,
    },
    certainty: null,
    match: { score: 70, band: 'good' },
    headline: '',
    difficulty: 'Easy',
    plantType: 'succulent',
    lifecycle: 'perennial',
    foliageRetention: 'evergreen',
    growthRate: 'fast',
    spreadHabit: 'spreading',
    size: {
      matureHeightCm: { min: 10, max: 30 },
      matureSpreadCm: { min: 60, max: 100 },
      spreadIndefinite: true,
      yearsToMature: 2,
      supportRequired: false,
      plantingSpacingCm: 50,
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
      texturesTolerated: ['sandy'],
      drainageTolerated: ['free_draining'],
      phTolerated: ['neutral'],
      phPreferred: 'neutral',
    },
    wateringNeed: 'low',
    safety: {
      toxicToCats: false,
      toxicToDogs: false,
      toxicToHumans: false,
      thorny: false,
      notes: null,
    },
    hardiness: null,
    potSuitable: true,
    disambiguation: null,
    ...overrides,
  };
}

describe('normalizeBotanicalName', () => {
  it('reduces a name to genus + specific epithet, lowercased', () => {
    expect(normalizeBotanicalName('Carpobrotus edulis')).toBe('carpobrotus edulis');
    expect(normalizeBotanicalName('  LAVANDULA   ANGUSTIFOLIA  ')).toBe('lavandula angustifolia');
  });

  it('strips cultivars in any quote style', () => {
    expect(normalizeBotanicalName("Lavandula angustifolia 'Hidcote'")).toBe(
      'lavandula angustifolia',
    );
    expect(normalizeBotanicalName('Lavandula angustifolia “Hidcote”')).toBe(
      'lavandula angustifolia',
    );
    expect(normalizeBotanicalName('Lavandula angustifolia ‘Munstead’')).toBe(
      'lavandula angustifolia',
    );
  });

  it('strips rank abbreviations and hybrid markers', () => {
    expect(normalizeBotanicalName('Lavandula x intermedia')).toBe('lavandula intermedia');
    expect(normalizeBotanicalName('Lavandula × intermedia')).toBe('lavandula intermedia');
    expect(normalizeBotanicalName('Thymus vulgaris subsp. alba')).toBe('thymus vulgaris');
    expect(normalizeBotanicalName('Rosa var. rubra')).toBe('rosa rubra');
  });

  it('strips authorities, digits and stray punctuation', () => {
    expect(normalizeBotanicalName('Carpobrotus edulis (L.) N.E.Br.')).toBe('carpobrotus edulis');
  });

  it('handles a genus-only name', () => {
    expect(normalizeBotanicalName('Delosperma')).toBe('delosperma');
    expect(normalizeBotanicalName('Delosperma spp.')).toBe('delosperma');
  });

  it('returns an empty string for unusable input', () => {
    expect(normalizeBotanicalName('')).toBe('');
    expect(normalizeBotanicalName('123 456')).toBe('');
  });
});

describe('normalizeGenus / normalizeFamily', () => {
  it('prefers the explicit genus field', () => {
    expect(normalizeGenus('Carpobrotus', 'Carpobrotus edulis')).toBe('carpobrotus');
  });

  it('falls back to the binomial when genus is missing', () => {
    expect(normalizeGenus('', 'Carpobrotus edulis')).toBe('carpobrotus');
  });

  it('normalises the family', () => {
    expect(normalizeFamily('Aizoaceae')).toBe('aizoaceae');
    expect(normalizeFamily('')).toBe('');
  });
});

describe('dedupeCandidates — same species under different names', () => {
  it('collapses duplicates and folds the names into alsoKnownAs', () => {
    const { candidates, dropped } = dedupeCandidates([
      candidate('Ice plant', 'Carpobrotus edulis'),
      candidate('Pigface', 'Carpobrotus edulis'),
      candidate('Noon flower', "Carpobrotus edulis 'Compact'"),
    ]);

    expect(candidates).toHaveLength(1);
    expect(dropped.duplicateSpecies).toBe(2);
    expect(candidates[0].identity.commonName).toBe('Ice plant');
    expect(candidates[0].identity.alsoKnownAs).toEqual(['Pigface', 'Noon flower']);
  });

  it('keeps the first (highest-scoring) entry, since callers sort first', () => {
    const { candidates } = dedupeCandidates([
      candidate('Best', 'Carpobrotus edulis', { match: { score: 90, band: 'excellent' } }),
      candidate('Worse', 'Carpobrotus edulis', { match: { score: 40, band: 'fair' } }),
    ]);
    expect(candidates[0].identity.commonName).toBe('Best');
  });

  it('does not duplicate a name already present, or echo the primary name', () => {
    const first = candidate('Ice plant', 'Carpobrotus edulis');
    first.identity.alsoKnownAs = ['Pigface'];
    const { candidates } = dedupeCandidates([
      first,
      candidate('Pigface', 'Carpobrotus edulis'),
      candidate('Ice plant', 'Carpobrotus edulis'),
    ]);
    expect(candidates[0].identity.alsoKnownAs).toEqual(['Pigface']);
  });

  it('keeps genuinely different species apart when no caps are set', () => {
    const { candidates } = dedupeCandidates([
      candidate('Hottentot fig', 'Carpobrotus edulis'),
      candidate('Angular pigface', 'Carpobrotus glaucescens'),
    ]);
    expect(candidates).toHaveLength(2);
  });
});

describe('dedupeCandidates — diversity caps (suggest)', () => {
  const suggestCaps = { maxPerGenus: 1, maxPerFunctionalGroup: 1 };

  it('caps entries per genus', () => {
    const { candidates, dropped } = dedupeCandidates(
      [
        candidate('Hottentot fig', 'Carpobrotus edulis'),
        candidate('Angular pigface', 'Carpobrotus glaucescens'),
      ],
      suggestCaps,
    );
    expect(candidates).toHaveLength(1);
    expect(dropped.genusCap).toBe(1);
  });

  it('collapses the real-world case: three ice plants across three genera', () => {
    const { candidates, dropped } = dedupeCandidates(
      [
        candidate('Ice plant', 'Carpobrotus edulis'),
        candidate('Trailing ice plant', 'Lampranthus spectabilis'),
        candidate('Pigface / noon flower', 'Delosperma cooperi'),
      ],
      suggestCaps,
    );

    // Different genera, so only the family+form+stature group catches these.
    expect(candidates).toHaveLength(1);
    expect(dropped.functionalGroupCap).toBe(2);
  });

  it('keeps plants of one family apart when their form or stature differs', () => {
    const { candidates } = dedupeCandidates(
      [
        candidate('Lavender', 'Lavandula angustifolia', {
          identity: {
            commonName: 'Lavender',
            alsoKnownAs: [],
            botanicalName: 'Lavandula angustifolia',
            genus: 'Lavandula',
            family: 'Lamiaceae',
            cultivar: null,
          },
          plantType: 'shrub',
        }),
        candidate('Creeping thyme', 'Thymus serpyllum', {
          identity: {
            commonName: 'Creeping thyme',
            alsoKnownAs: [],
            botanicalName: 'Thymus serpyllum',
            genus: 'Thymus',
            family: 'Lamiaceae',
            cultivar: null,
          },
          plantType: 'herb',
        }),
      ],
      suggestCaps,
    );
    // Same family, different growth form → both are real choices.
    expect(candidates).toHaveLength(2);
  });

  it('separates a groundcover from a tall shrub in the same family and form', () => {
    const groundcover = candidate('Low creeper', 'Genus alpha', {
      identity: {
        commonName: 'Low creeper',
        alsoKnownAs: [],
        botanicalName: 'Genus alpha',
        genus: 'Genusa',
        family: 'Testaceae',
        cultivar: null,
      },
      plantType: 'shrub',
      size: { ...candidate('x', 'y').size, matureHeightCm: { min: 10, max: 25 } },
    });
    const tall = candidate('Big bush', 'Otherus beta', {
      identity: {
        commonName: 'Big bush',
        alsoKnownAs: [],
        botanicalName: 'Otherus beta',
        genus: 'Otherus',
        family: 'Testaceae',
        cultivar: null,
      },
      plantType: 'shrub',
      size: { ...candidate('x', 'y').size, matureHeightCm: { min: 250, max: 400 } },
    });

    const { candidates } = dedupeCandidates([groundcover, tall], suggestCaps);
    expect(candidates).toHaveLength(2);
  });

  it('keeps a candidate with no usable botanical name rather than dropping it', () => {
    const { candidates } = dedupeCandidates(
      [candidate('Mystery plant', ''), candidate('Ice plant', 'Carpobrotus edulis')],
      suggestCaps,
    );
    expect(candidates).toHaveLength(2);
  });

  it('is a no-op on an empty list', () => {
    const { candidates, dropped } = dedupeCandidates([], suggestCaps);
    expect(candidates).toEqual([]);
    expect(dropped).toEqual({ duplicateSpecies: 0, genusCap: 0, functionalGroupCap: 0 });
  });
});
