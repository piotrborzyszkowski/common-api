/**
 * The care-activity vocabulary — the closed set of jobs a reminder can be.
 *
 * Why this exists at all: `short_name` used to be free prose, which made the
 * most-repeated string in the app (every row of the reminder list) depend on the
 * model getting the output language right. That is a probabilistic guarantee for
 * a string carrying no information the structured fields don't already have. An
 * enum moves it to a deterministic one: the client renders a label from its own
 * localized catalogue and the language question disappears for titles.
 *
 * Two axes, because one is not enough. `activity` says WHAT the job is; `variant`
 * says which technique or material, and that distinction is real horticulture,
 * not decoration — "prune" covers a light summer tidy and a hard renovation cut
 * into old wood, and a gardener who confuses them loses the plant. The variants
 * follow standard practice (RHS pruning groups, the two-pass summer/winter
 * regime for trained fruit, hardening off before a plant goes back outside).
 *
 * This table is the single source of truth for three consumers that must never
 * drift apart:
 *   - the JSON schema (which values the model may emit),
 *   - the system prompt (what each value means, rendered from `hint`),
 *   - the post-processing clamp (category derivation and variant legality).
 *
 * Adding a value is a client-visible contract change: a shipped mobile build has
 * no translation for a value that did not exist when it was built. That is what
 * `short_name` is retained for — see CarePlanReminder in ./types.
 */
// Type-only import: types.ts imports the activity types back from here, and a
// type-only cycle is erased at emit rather than becoming a require() loop.
import type { ReminderCategory } from './types';

interface ActivitySpec {
  /** Derived server-side onto the reminder; the model never picks it. */
  readonly category: ReminderCategory;
  /** Legal `variant` values for this activity. Empty = variant must be null. */
  readonly variants: readonly string[];
  /** One telegraphic line, rendered into the system prompt verbatim. */
  readonly hint: string;
}

/**
 * Ordered by category so the rendered prompt groups sensibly. Every entry is
 * licensed by something the v4 profile actually produces — the model classifies
 * against data it was given rather than inventing jobs for the plant.
 */
export const CARE_ACTIVITIES = {
  // ── watering ──
  water: {
    category: 'watering',
    variants: ['top', 'bottom', 'soak_and_dry', 'keep_evenly_moist'],
    hint: 'routine watering through the active season; variant mirrors `watering.method`',
  },
  water_establishment: {
    category: 'watering',
    variants: ['top', 'bottom', 'soak_and_dry', 'keep_evenly_moist'],
    hint: 'denser watering while a newly planted specimen roots in; use ONLY with anchor "planted_at" and `watering.establishmentWeeks` as duration_weeks',
  },
  water_winter_reduced: {
    category: 'watering',
    variants: ['top', 'bottom', 'soak_and_dry', 'keep_evenly_moist'],
    hint: 'the reduced dormant-season cadence implied by `watering.winterFactor` > 1; omit entirely when winterFactor is 0 (stop watering)',
  },
  raise_humidity: {
    category: 'watering',
    variants: ['mist_foliage', 'pebble_tray', 'humidifier', 'group_plants'],
    hint: 'raise air humidity around the plant; licensed by `humidity.boost` or `watering.method` misting_only',
  },

  // ── fertilizing ──
  fertilize: {
    category: 'fertilizing',
    variants: [
      'balanced',
      'high_nitrogen',
      'high_potash',
      'ericaceous',
      'slow_release',
      'foliar',
      'organic_matter',
    ],
    hint: 'feed; high_nitrogen for leaf growth early, high_potash for flowering/fruiting, ericaceous when `soil.phTolerated` is acidic-only, slow_release for a once-a-season granular dose',
  },

  // ── pruning ──
  prune: {
    category: 'pruning',
    variants: [
      'formative',
      'maintenance',
      'renovation',
      'coppice',
      'pollard',
      'shear',
      'pinch',
      'sucker_removal',
      'fruit_summer',
      'fruit_winter',
      'cane_thinning',
    ],
    hint: 'cutting growth; formative = shape a young plant, maintenance = routine thinning and the dead/damaged/diseased, renovation = hard cut into old wood on a neglected shrub, coppice = to near ground, pollard = back to a permanent framework of old trunks, shear = formal hedge or topiary, pinch = tips for bushiness, sucker_removal = rootstock suckers on grafted plants, fruit_summer/fruit_winter = the two-pass regime for trained fruit, cane_thinning = fruited canes on cane fruit',
  },
  deadhead: {
    category: 'pruning',
    variants: ['single_blooms', 'shear_over'],
    hint: 'remove spent flowers to prolong display; only when `flowering` is non-null',
  },
  harvest: {
    category: 'pruning',
    variants: ['cut_and_come_again', 'single_harvest', 'pick_ripe'],
    hint: 'pick the crop; only when `edible` is non-null, in `edible.harvestSeasons`',
  },

  // ── winter maintenance ──
  winter_protect: {
    category: 'winter_maintenance',
    variants: [
      'fleece_wrap',
      'mulch_crown',
      'pot_insulation',
      'cloche',
      'move_to_shelter',
      'windbreak',
    ],
    hint: 'protect a plant that stays outdoors; licensed by `hardiness.needsCover` / `coverMethod` / `borderline`. pot_insulation for `container.frostProofPotNeeded`',
  },
  move_indoors: {
    category: 'winter_maintenance',
    variants: ['dark_dormant', 'bright_cool', 'bright_warm'],
    hint: 'bring the plant under cover for winter; licensed by `hardiness.canOverwinterIndoors`, variant from `hardiness.overwintering.light` and its temperature band',
  },
  move_outdoors: {
    category: 'winter_maintenance',
    variants: ['harden_off', 'direct'],
    hint: 'the spring counterpart — pair it with every move_indoors, or the plant never comes back out. harden_off = gradual reacclimatisation over 1-2 weeks',
  },

  // ── other ──
  repot: {
    category: 'other',
    variants: ['pot_on', 'top_dress', 'refresh_mix', 'root_prune'],
    hint: 'container work on the cycle in `container.repotEveryYears`; pot_on = size up, top_dress = replace the top layer of a mature plant that should not be moved',
  },
  mulch: {
    category: 'other',
    variants: ['bark', 'compost', 'gravel', 'straw'],
    hint: 'growing-season mulch for moisture and weeds — NOT frost protection, which is winter_protect/mulch_crown',
  },
  divide: {
    category: 'other',
    variants: ['lift_and_split', 'remove_offsets'],
    hint: 'split a congested clump every few years; clumping perennials and offsetting succulents only',
  },
  inspect_pests: {
    category: 'other',
    variants: ['pests', 'disease', 'general_check'],
    hint: 'scheduled check for the specific problems in `commonProblems`; not generic "look at your plant" filler',
  },
  clean_leaves: {
    category: 'other',
    variants: ['wipe', 'rinse'],
    hint: 'dust off indoor foliage so it can photosynthesise; broad-leaved houseplants only',
  },
  support_stake: {
    category: 'other',
    variants: ['stake', 'tie_in', 'install_frame', 'check_ties'],
    hint: 'staking and tying; licensed by `size.supportRequired`, a tall/brittle habit, or a windy site. check_ties catches ties strangling a thickening stem',
  },
  weed: {
    category: 'other',
    variants: [],
    hint: 'clear competing growth around an outdoor planting; never for a houseplant',
  },
  other: {
    category: 'other',
    variants: [],
    hint: 'LAST RESORT for a genuine job no value above covers. Never pick it just to get a nicer title — the client shows `short_name` here, which is the one case where the title is not localized deterministically',
  },
} as const satisfies Record<string, ActivitySpec>;

export type CareActivity = keyof typeof CARE_ACTIVITIES;

export const CARE_ACTIVITY_VALUES = Object.keys(CARE_ACTIVITIES) as CareActivity[];

/**
 * Every variant across every activity, deduplicated. The wire carries one flat
 * `variant` enum rather than a per-activity union because strict structured
 * outputs cannot express "this enum depends on that field" — legality is a
 * server-side check instead (see clampCarePlanReminder).
 */
export const CARE_VARIANT_VALUES: string[] = [
  ...new Set(CARE_ACTIVITY_VALUES.flatMap((a) => [...CARE_ACTIVITIES[a].variants])),
];

export type CareVariant = string;

export function isCareActivity(value: unknown): value is CareActivity {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CARE_ACTIVITIES, value);
}

/** The category is derived, never taken from the model — they cannot disagree. */
export function categoryForActivity(activity: CareActivity): ReminderCategory {
  return CARE_ACTIVITIES[activity].category;
}

/** True when `variant` is one this activity actually allows. */
export function isVariantOf(activity: CareActivity, variant: unknown): boolean {
  return (
    typeof variant === 'string' &&
    (CARE_ACTIVITIES[activity].variants as readonly string[]).includes(variant)
  );
}

/**
 * The vocabulary as prompt text. Rendered from the table so the prompt cannot
 * drift from the schema — the failure mode being a model told about a value the
 * schema rejects, or worse, never told about one it should be using.
 */
export function renderActivityVocabulary(): string {
  return CARE_ACTIVITY_VALUES.map((activity) => {
    const spec = CARE_ACTIVITIES[activity];
    const variants = spec.variants.length ? ` [variant: ${spec.variants.join(' | ')}]` : ' [variant: null]';
    return `- ${activity} (${spec.category})${variants} — ${spec.hint}`;
  }).join('\n');
}
