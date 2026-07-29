/**
 * Taxonomic normalisation and near-duplicate collapsing.
 *
 * The problem this solves, verbatim from a real result set: "Ice plant",
 * "Trailing ice plant" and "Pigface / noon flower" came back as three separate
 * recommendations. They are the same thing to a gardener — creeping succulent
 * groundcovers in Aizoaceae — but they are sold under different regional common
 * names and are split across Carpobrotus, Delosperma and Lampranthus. So:
 *
 *   - deduping on common name fails (three different names);
 *   - deduping on genus fails (three different genera);
 *   - only family + growth form catches it.
 *
 * The prompt asks for distinct results; this module enforces it, on the same
 * principle as the rest of the post-processing — the model is never trusted for
 * something the client would visibly suffer from.
 */
import { CandidateSummary } from './types';

/**
 * Reduces a botanical name to a comparable key: `Lavandula angustifolia
 * 'Hidcote'` and `LAVANDULA  ANGUSTIFOLIA var. alba` both become
 * `lavandula angustifolia`.
 *
 * Only genus + specific epithet survive, because that is the level at which two
 * entries are "the same plant" for listing purposes. Cultivars and varieties are
 * deliberately collapsed — offering a user three cultivars of one species as
 * three recommendations is the same failure in a subtler form.
 */
export function normalizeBotanicalName(raw: string): string {
  if (!raw) return '';

  const cleaned = raw
    .toLowerCase()
    // Cultivar names in quotes: 'Hidcote', "Hidcote", ‘Hidcote’
    .replace(/['"‘’“”][^'"‘’“”]*['"‘’“”]/g, ' ')
    // Hybrid markers and rank abbreviations.
    .replace(/[×✕✖]/g, ' ')
    .replace(/\b(subsp|ssp|var|cv|forma|f|sp|spp|hybrid|group)\.?\b/g, ' ')
    // Anything that is not a letter or space (authorities, digits, punctuation).
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';

  // A bare "x" left over from "Genus x species" is a hybrid marker, not a word.
  const tokens = cleaned.split(' ').filter((t) => t.length > 1 || t !== 'x');
  return tokens.slice(0, 2).join(' ');
}

/** Genus key — first token of the normalised binomial, or the genus field. */
export function normalizeGenus(genus: string, botanicalName: string): string {
  const fromGenus = genus?.toLowerCase().replace(/[^a-z]/g, '');
  if (fromGenus) return fromGenus;
  return normalizeBotanicalName(botanicalName).split(' ')[0] ?? '';
}

export function normalizeFamily(family: string): string {
  return (family || '').toLowerCase().replace(/[^a-z]/g, '');
}

/**
 * Groups plants that a user would experience as interchangeable even across
 * genera: same family AND same growth form AND overlapping stature.
 *
 * Family alone would be too aggressive — Rosaceae covers both apple trees and
 * strawberries — so form and size have to agree too.
 */
function functionalGroupKey(c: CandidateSummary): string {
  const family = normalizeFamily(c.identity?.family ?? '');
  if (!family) return '';
  // Stature bucket, so a 10 cm groundcover and a 3 m shrub in one family stay
  // distinct: 0 = under 50 cm, 1 = under 200 cm, 2 = taller.
  const maxH = c.size?.matureHeightCm?.max ?? 0;
  const bucket = maxH < 50 ? 0 : maxH < 200 ? 1 : 2;
  return `${family}|${c.plantType}|${bucket}`;
}

export interface DedupeOptions {
  /** Max entries sharing one genus. Suggest: 1. Identify: unlimited. */
  maxPerGenus?: number;
  /** Max entries in one family+form+stature group. Suggest: 1. */
  maxPerFunctionalGroup?: number;
}

export interface DedupeResult {
  candidates: CandidateSummary[];
  /** Counts per reason, for logging — silent filtering is hard to debug. */
  dropped: { duplicateSpecies: number; genusCap: number; functionalGroupCap: number };
}

/**
 * Collapses duplicates and enforces diversity caps, preserving input order
 * (callers sort by score first, so the best of each group survives).
 *
 * When two entries are the same species, the loser's names are folded into the
 * winner's `alsoKnownAs` rather than discarded — that is what turns three
 * "ice plant" cards into one card reading
 * "Ice plant (also: Pigface, Noon flower)".
 */
export function dedupeCandidates(
  candidates: CandidateSummary[],
  options: DedupeOptions = {},
): DedupeResult {
  const { maxPerGenus = Infinity, maxPerFunctionalGroup = Infinity } = options;

  const bySpecies = new Map<string, CandidateSummary>();
  const genusCounts = new Map<string, number>();
  const groupCounts = new Map<string, number>();
  const kept: CandidateSummary[] = [];
  const dropped = { duplicateSpecies: 0, genusCap: 0, functionalGroupCap: 0 };

  for (const candidate of candidates) {
    const identity = candidate.identity;
    const speciesKey = normalizeBotanicalName(identity?.botanicalName ?? '');
    // No usable botanical name: keep it rather than guess, but it cannot
    // participate in dedupe. Better a rare duplicate than a wrongly dropped
    // result.
    if (!speciesKey) {
      kept.push(candidate);
      continue;
    }

    const existing = bySpecies.get(speciesKey);
    if (existing) {
      mergeNames(existing, candidate);
      dropped.duplicateSpecies++;
      continue;
    }

    const genusKey = normalizeGenus(identity?.genus ?? '', identity?.botanicalName ?? '');
    if (genusKey && (genusCounts.get(genusKey) ?? 0) >= maxPerGenus) {
      dropped.genusCap++;
      continue;
    }

    const groupKey = functionalGroupKey(candidate);
    if (groupKey && (groupCounts.get(groupKey) ?? 0) >= maxPerFunctionalGroup) {
      dropped.functionalGroupCap++;
      continue;
    }

    bySpecies.set(speciesKey, candidate);
    if (genusKey) genusCounts.set(genusKey, (genusCounts.get(genusKey) ?? 0) + 1);
    if (groupKey) groupCounts.set(groupKey, (groupCounts.get(groupKey) ?? 0) + 1);
    kept.push(candidate);
  }

  return { candidates: kept, dropped };
}

/**
 * Folds a duplicate's common names into the survivor, de-duplicated
 * case-insensitively and excluding the survivor's own primary name.
 */
function mergeNames(winner: CandidateSummary, loser: CandidateSummary): void {
  const seen = new Set<string>();
  const primary = (winner.identity.commonName || '').toLowerCase();
  seen.add(primary);

  const merged: string[] = [];
  for (const name of [
    ...(winner.identity.alsoKnownAs ?? []),
    loser.identity?.commonName ?? '',
    ...(loser.identity?.alsoKnownAs ?? []),
  ]) {
    const trimmed = (name || '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(trimmed);
  }

  winner.identity.alsoKnownAs = merged;
}
