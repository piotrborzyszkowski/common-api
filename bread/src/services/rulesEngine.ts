/**
 * Deterministic, holistic rules engine for bake analysis (v1).
 *
 * It evaluates the bake AS A WHOLE — recipe parameters, the set of stages the
 * baker captured, free-text observations, and per-photo captions are all fused
 * into one context, then a fixed set of rules fire against that context. Each
 * rule emits a hint in the canonical shape:
 *
 *     observed issue → likely cause → suggested adjustment
 *
 * This is intentionally NOT vision: the v1 engine does not decode image pixels.
 * It reasons over recipe signals plus any textual observations the baker
 * supplied. Because it sits behind the analysisEngine gateway and only consumes
 * the public request contract, it can later be replaced by (or blended with) an
 * AI/vision engine without any change to the request/response contract.
 */
import {
  BakeAnalysisRequest,
  BakeAnalysisResult,
  BakeHint,
  BakeStage,
} from '../models/bakeAnalysis';

interface RuleContext {
  req: BakeAnalysisRequest;
  stages: Set<BakeStage>;
  /** Lowercased corpus of all baker-supplied text (observations + captions). */
  text: string;
}

/**
 * True if any phrase appears in the baker's text corpus as a whole word/phrase.
 *
 * Uses word boundaries rather than naive substring matching so we don't get
 * false positives like "inflate" → "flat", "stored" → "tore", or
 * "condensed" → "dense".
 */
function mentions(ctx: RuleContext, phrases: string[]): boolean {
  return phrases.some((p) => {
    const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`).test(ctx.text);
  });
}

type Rule = (ctx: RuleContext) => BakeHint | null;

// ──────────────────────────── Individual rules ──────────────────────────────

/**
 * Large, irregular holes / very open crumb → over-fermentation.
 * This is the headline example from the product spec. Fires on a textual
 * observation OR on a recipe signal (lots of leavening + a long, warm bulk).
 * Confidence is boosted when both agree.
 */
const overproofOpenCrumb: Rule = (ctx) => {
  const textual = mentions(ctx, [
    'large hole',
    'big hole',
    'huge hole',
    'holes too large',
    'too holey',
    'tunnel',
    'gummy hole',
  ]);

  const lev = ctx.req.recipe.leavening;
  const bulk = ctx.req.recipe.bulkFermentation;
  const lotsOfLeavening =
    typeof lev?.amountPct === 'number' &&
    lev.amountPct >= (lev.type === 'commercial_yeast' ? 1.2 : 25);
  const longWarmBulk =
    (typeof bulk?.durationMin === 'number' && bulk.durationMin >= 300) ||
    (typeof bulk?.temperatureC === 'number' && bulk.temperatureC >= 27);
  const recipeSignal = lotsOfLeavening && longWarmBulk;

  if (!textual && !recipeSignal) return null;

  const signals: string[] = [];
  if (textual) signals.push('observation: oversized/irregular holes');
  if (lotsOfLeavening) signals.push(`high leavening (${lev?.amountPct}%)`);
  if (longWarmBulk) signals.push('long/warm bulk fermentation');

  const stages: BakeStage[] = [];
  if (ctx.stages.has('crumb')) stages.push('crumb');
  if (ctx.stages.has('baked')) stages.push('baked');

  return {
    code: 'open_crumb_overproof',
    severity: 'medium',
    observation: 'Crumb shows oversized, irregular holes (over-open structure).',
    likelyCause:
      'Over-fermentation — too much leavening and/or a bulk that ran too long or too warm, so the dough overshot before baking.',
    suggestedAdjustment:
      'Reduce the levain/yeast amount or shorten the bulk, and watch dough cues (≈30–50% rise, domed and jiggly) rather than the clock. Ferment a couple of degrees cooler if your kitchen is warm.',
    confidence: textual && recipeSignal ? 0.8 : textual ? 0.6 : 0.5,
    evidence: { stages, signals },
  };
};

/**
 * Dense, gummy, tight crumb → under-proof or under-bake.
 */
const denseCrumb: Rule = (ctx) => {
  const textual = mentions(ctx, [
    'dense',
    'gummy',
    'tight crumb',
    "didn't rise",
    'did not rise',
    'no rise',
    'undercooked',
    'underbaked',
    'doughy',
  ]);

  const bulk = ctx.req.recipe.bulkFermentation;
  const shortCoolBulk =
    (typeof bulk?.durationMin === 'number' && bulk.durationMin <= 120) ||
    (typeof bulk?.temperatureC === 'number' && bulk.temperatureC <= 20);

  if (!textual && !shortCoolBulk) return null;

  const signals: string[] = [];
  if (textual) signals.push('observation: dense/gummy crumb');
  if (shortCoolBulk) signals.push('short/cool bulk fermentation');

  const stages: BakeStage[] = [];
  if (ctx.stages.has('crumb')) stages.push('crumb');

  return {
    code: 'dense_crumb_underproof',
    severity: 'medium',
    observation: 'Crumb is dense, tight, or gummy.',
    likelyCause:
      'Under-fermentation or under-baking — the dough lacked time/warmth to develop gas, or the loaf came out before the interior set.',
    suggestedAdjustment:
      'Extend the bulk until the dough is visibly puffy and jiggly, proof a touch longer, and bake to an internal temperature of ~96–99°C (205–210°F) for an open, well-set crumb.',
    confidence: textual && shortCoolBulk ? 0.75 : 0.55,
    evidence: { stages, signals },
  };
};

/**
 * Flat loaf / no oven spring → over-proof or weak gluten/shaping.
 */
const flatLoaf: Rule = (ctx) => {
  const textual = mentions(ctx, [
    'flat',
    'spread out',
    'no oven spring',
    "didn't rise in the oven",
    'pancake',
    'no spring',
    'collapsed',
  ]);
  if (!textual) return null;

  const stages: BakeStage[] = [];
  for (const s of ['shaped', 'before_baking', 'baked'] as BakeStage[]) {
    if (ctx.stages.has(s)) stages.push(s);
  }

  return {
    code: 'flat_loaf_overproof',
    severity: 'high',
    observation: 'Loaf baked up flat with little or no oven spring.',
    likelyCause:
      'Most often over-proofing (the dough exhausted its rise before baking), or under-developed gluten / slack shaping that could not hold structure.',
    suggestedAdjustment:
      'Proof a little less and bake while the dough still has spring left, tighten up shaping for more surface tension, and make sure gluten is well developed before bulk.',
    confidence: 0.6,
    evidence: { stages, signals: ['observation: flat / poor oven spring'] },
  };
};

/**
 * Pale crust → oven too cool, under-baked, or no steam-then-dry phase.
 */
const paleCrust: Rule = (ctx) => {
  const textual = mentions(ctx, ['pale', 'light crust', 'no color', 'undercolored', 'blonde']);
  const bake = ctx.req.recipe.bake;
  const lowHeat = typeof bake?.temperatureC === 'number' && bake.temperatureC < 200;
  if (!textual && !lowHeat) return null;

  const signals: string[] = [];
  if (textual) signals.push('observation: pale crust');
  if (lowHeat) signals.push(`low bake temperature (${bake?.temperatureC}°C)`);

  const stages: BakeStage[] = [];
  if (ctx.stages.has('baked')) stages.push('baked');

  return {
    code: 'pale_crust_low_heat',
    severity: 'low',
    observation: 'Crust came out pale / under-colored.',
    likelyCause:
      'Oven too cool or bake too short for good Maillard browning — or the loaf stayed covered/steamed for too much of the bake.',
    suggestedAdjustment:
      'Bake hotter (≈230–250°C / 450–480°F) and uncover for the final third so the crust can dry and color. A touch of sugar/malt or a longer cold proof also deepens color.',
    confidence: textual && lowHeat ? 0.7 : 0.5,
    evidence: { stages, signals },
  };
};

/**
 * Burnt / very dark crust → oven too hot or bake too long.
 */
const darkCrust: Rule = (ctx) => {
  const textual = mentions(ctx, ['burnt', 'burned', 'too dark', 'scorched', 'over-baked', 'overbaked']);
  const bake = ctx.req.recipe.bake;
  const highHeat = typeof bake?.temperatureC === 'number' && bake.temperatureC > 250;
  if (!textual && !highHeat) return null;

  const signals: string[] = [];
  if (textual) signals.push('observation: dark/burnt crust');
  if (highHeat) signals.push(`high bake temperature (${bake?.temperatureC}°C)`);

  const stages: BakeStage[] = [];
  if (ctx.stages.has('baked')) stages.push('baked');

  return {
    code: 'dark_crust_high_heat',
    severity: 'low',
    observation: 'Crust is very dark or scorched.',
    likelyCause: 'Oven too hot or bake too long for this loaf size.',
    suggestedAdjustment:
      'Drop the temperature by 10–20°C, move the loaf up off the oven floor, or tent with foil for the last few minutes. Bake to internal temperature rather than purely on time.',
    confidence: textual && highHeat ? 0.7 : 0.5,
    evidence: { stages, signals },
  };
};

/**
 * Blowout / no ear at the score → scoring depth/angle or steam problem.
 */
const scoringBlowout: Rule = (ctx) => {
  const textual = mentions(ctx, ['blowout', 'blow out', 'burst', 'no ear', 'tore', 'ripped open']);
  if (!textual) return null;

  const stages: BakeStage[] = [];
  for (const s of ['scoring', 'baked'] as BakeStage[]) {
    if (ctx.stages.has(s)) stages.push(s);
  }

  return {
    code: 'poor_scoring_blowout',
    severity: 'low',
    observation: 'Loaf burst at the side / produced no ear.',
    likelyCause:
      'Shallow or wrongly-angled scoring, too little steam, or slightly under-proofed dough escaping at its weakest point.',
    suggestedAdjustment:
      'Score one decisive ~45° slash about 0.5–1 cm deep, bake with strong steam for the first 15–20 minutes (lid on / covered), and make sure the dough is adequately proofed.',
    confidence: 0.55,
    evidence: { stages, signals: ['observation: blowout / missing ear'] },
  };
};

/**
 * High hydration + beginner → handling-difficulty advisory (holistic, recipe +
 * metadata). Informational, not a defect.
 */
const highHydrationHandling: Rule = (ctx) => {
  const hyd = ctx.req.recipe.hydrationPct;
  const level = ctx.req.metadata?.experienceLevel;
  if (typeof hyd !== 'number' || hyd < 78 || level !== 'beginner') return null;

  return {
    code: 'high_hydration_handling',
    severity: 'info',
    observation: `Recipe is high hydration (${hyd}%) and you flagged yourself as a beginner.`,
    likelyCause:
      'High-hydration dough is slack and sticky, which makes shaping and handling harder and can read as "failed" bakes while you build the technique.',
    suggestedAdjustment:
      'Consider dropping hydration to ~70–73% while you dial in the process, use wet hands and a bench scraper, and add coil/stretch-and-folds during bulk to build strength.',
    confidence: 0.5,
    evidence: { stages: [], signals: [`hydration ${hyd}%`, 'experience: beginner'] },
  };
};

/**
 * Missing / very low salt → runaway fermentation and bland flavor.
 */
const lowSalt: Rule = (ctx) => {
  const salt = ctx.req.recipe.saltPct;
  if (typeof salt !== 'number' || salt >= 1.5) return null;

  return {
    code: 'low_salt',
    severity: salt === 0 ? 'medium' : 'low',
    observation:
      salt === 0
        ? 'Recipe appears to contain no salt.'
        : `Salt is low for bread (${salt}% of flour).`,
    likelyCause:
      'Salt controls fermentation rate and tightens gluten. Too little lets the dough ferment too fast (slack, over-open, hard to time) and tastes flat.',
    suggestedAdjustment:
      'Aim for ~1.8–2.2% salt by flour weight for balanced flavor and a more controllable, predictable ferment.',
    confidence: 0.6,
    evidence: { stages: [], signals: [`salt ${salt}%`] },
  };
};

const RULES: Rule[] = [
  overproofOpenCrumb,
  denseCrumb,
  flatLoaf,
  paleCrust,
  darkCrust,
  scoringBlowout,
  highHydrationHandling,
  lowSalt,
];

// ──────────────────────────── Orchestration ─────────────────────────────────

function buildTextCorpus(req: BakeAnalysisRequest): string {
  const parts: string[] = [];
  for (const o of req.metadata?.observations ?? []) parts.push(o);
  for (const p of req.stagePhotos) if (p.caption) parts.push(p.caption);
  if (req.recipe.notes) parts.push(req.recipe.notes);
  // Normalize typographic apostrophes so phrases like "didn't" match regardless
  // of whether the client sent a straight or curly apostrophe.
  return parts.join(' \n ').replace(/’/g, "'").toLowerCase();
}

export function analyzeBakeWithRules(req: BakeAnalysisRequest): BakeAnalysisResult {
  const stages = new Set<BakeStage>(req.stagePhotos.map((p) => p.stage));
  const ctx: RuleContext = { req, stages, text: buildTextCorpus(req) };

  const hints: BakeHint[] = [];
  for (const rule of RULES) {
    const hint = rule(ctx);
    if (hint) hints.push(hint);
  }
  // Most actionable first.
  const severityRank: Record<string, number> = { high: 0, medium: 1, low: 2, info: 3 };
  hints.sort(
    (a, b) =>
      severityRank[a.severity] - severityRank[b.severity] || b.confidence - a.confidence,
  );

  // Coverage warnings — tell the client when missing stages limit the diagnosis.
  const warnings: string[] = [];
  if (!stages.has('crumb')) {
    warnings.push('No "crumb" photo provided — crumb-structure diagnosis is limited.');
  }
  if (stages.size === 1) {
    warnings.push(
      'Only one stage was provided — holistic analysis improves with more stages across the bake.',
    );
  }

  const summary =
    hints.length === 0
      ? 'No issues detected from the provided recipe and observations. Add stage photos with captions (or note any problems) to get more specific hints.'
      : `Detected ${hints.length} potential issue${hints.length === 1 ? '' : 's'} across the bake. Top concern: ${hints[0].observation}`;

  return { summary, hints, warnings };
}
