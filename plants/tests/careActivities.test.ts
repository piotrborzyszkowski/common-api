/**
 * The care-activity vocabulary is a client contract: mobile builds ship a
 * translation catalogue keyed by these exact tokens, so a rename is a breaking
 * change that shows up as untranslated reminder titles on devices in the field.
 *
 * These tests guard the invariants that keep the three consumers of the table —
 * JSON schema, system prompt and post-processing clamp — from drifting apart.
 */
import {
  CARE_ACTIVITIES,
  CARE_ACTIVITY_VALUES,
  CARE_VARIANT_VALUES,
  categoryForActivity,
  isCareActivity,
  isVariantOf,
  renderActivityVocabulary,
} from '../src/llm/careActivities';
import { CARE_PLAN_SCHEMA } from '../src/llm/schemas';
import { CARE_PLAN_SYSTEM_PROMPT } from '../src/llm/prompts';

const REMINDER_SCHEMA = (CARE_PLAN_SCHEMA as any).properties.reminders.items;

describe('care activity vocabulary', () => {
  it('keeps "other" as the escape hatch', () => {
    // Without it a model that finds no fitting activity has no legal answer.
    expect(isCareActivity('other')).toBe(true);
    expect(CARE_ACTIVITIES.other.variants).toHaveLength(0);
  });

  it('maps every activity to one of the five reminder categories', () => {
    const categories = ['watering', 'fertilizing', 'pruning', 'winter_maintenance', 'other'];
    for (const activity of CARE_ACTIVITY_VALUES) {
      expect(categories).toContain(categoryForActivity(activity));
    }
  });

  it('uses lower_snake_case tokens throughout', () => {
    for (const token of [...CARE_ACTIVITY_VALUES, ...CARE_VARIANT_VALUES]) {
      expect(token).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('pairs move_indoors with move_outdoors', () => {
    // A plant brought in for winter that is never scheduled to go back out is a
    // half-finished plan, so both halves must exist in the vocabulary.
    expect(isCareActivity('move_indoors')).toBe(true);
    expect(isCareActivity('move_outdoors')).toBe(true);
  });

  it('accepts a variant only for the activity that owns it', () => {
    expect(isVariantOf('prune', 'renovation')).toBe(true);
    expect(isVariantOf('prune', 'pollard')).toBe(true);
    expect(isVariantOf('fertilize', 'renovation')).toBe(false);
    expect(isVariantOf('weed', 'bark')).toBe(false);
    expect(isVariantOf('prune', null)).toBe(false);
  });

  it('exposes every activity variant in the flat wire enum', () => {
    for (const activity of CARE_ACTIVITY_VALUES) {
      for (const variant of CARE_ACTIVITIES[activity].variants) {
        expect(CARE_VARIANT_VALUES).toContain(variant);
      }
    }
  });

  it('deduplicates variants shared between activities', () => {
    expect(new Set(CARE_VARIANT_VALUES).size).toBe(CARE_VARIANT_VALUES.length);
  });
});

describe('vocabulary / schema / prompt agreement', () => {
  it('offers the schema exactly the activities in the table', () => {
    expect(REMINDER_SCHEMA.properties.activity.enum).toEqual(CARE_ACTIVITY_VALUES);
  });

  it('offers the schema every variant, plus null', () => {
    expect(REMINDER_SCHEMA.properties.variant.enum).toEqual([...CARE_VARIANT_VALUES, null]);
    expect(REMINDER_SCHEMA.properties.variant.type).toEqual(['string', 'null']);
  });

  it('does not ask the model for category — it is derived', () => {
    expect(REMINDER_SCHEMA.properties.category).toBeUndefined();
    expect(REMINDER_SCHEMA.required).not.toContain('category');
  });

  it('teaches the prompt every value the schema will accept', () => {
    // A value in the schema but not the prompt is one the model never learns to
    // use; a value in the prompt but not the schema is a guaranteed parse error.
    const vocabulary = renderActivityVocabulary();
    for (const activity of CARE_ACTIVITY_VALUES) {
      expect(vocabulary).toContain(`- ${activity} (`);
    }
    for (const variant of CARE_VARIANT_VALUES) {
      expect(vocabulary).toContain(variant);
    }
    expect(CARE_PLAN_SYSTEM_PROMPT).toContain(vocabulary);
  });

  it('states the anchor rules the clamp enforces', () => {
    expect(CARE_PLAN_SYSTEM_PROMPT).toContain('planted_at');
    expect(CARE_PLAN_SYSTEM_PROMPT).toContain('duration_weeks');
    expect(CARE_PLAN_SYSTEM_PROMPT).toMatch(/last resort/i);
  });
});
