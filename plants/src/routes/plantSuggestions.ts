import { Router, Request, Response } from 'express';
import { AppDataSource } from '../config/database';
import { PlantSpecies } from '../entities/PlantSpecies';
import { Area } from '../entities/Area';

const router = Router();

const speciesRepo = () => AppDataSource.getRepository(PlantSpecies);
const areaRepo = () => AppDataSource.getRepository(Area);

interface EnvironmentOverride {
  soilType?: string;
  phMin?: number;
  phMax?: number;
  lightCondition?: string;
}

interface SuggestionRequest {
  queryText?: string;
  areaId?: string;
  environmentOverride?: EnvironmentOverride;
  pageSize?: number;
  cursor?: string;
}

interface PlantSuggestion {
  speciesId: string;
  displayName: string;
  scientificName: string;
  shortDescription: string | null;
  matchScore: number;
  matchReasons: string[];
  soilType: string | null;
  phMin: number | null;
  phMax: number | null;
  lightPreference: string | null;
}

function computeMatchScore(
  species: PlantSpecies,
  env: EnvironmentOverride,
  queryText?: string,
): { score: number; reasons: string[] } {
  let score = 0.5;
  const reasons: string[] = [];

  // Text relevance
  if (queryText) {
    const q = queryText.toLowerCase();
    const nameMatch = species.commonName.toLowerCase().includes(q);
    const sciMatch = species.scientificName.toLowerCase().includes(q);
    const descMatch = species.shortDescription?.toLowerCase().includes(q);
    const tagMatch = species.tags?.some((t) => t.toLowerCase().includes(q));

    if (nameMatch) {
      score += 0.2;
      reasons.push('Name matches your search');
    }
    if (sciMatch) {
      score += 0.1;
      reasons.push('Scientific name matches');
    }
    if (descMatch) {
      score += 0.05;
      reasons.push('Description matches');
    }
    if (tagMatch) {
      score += 0.05;
      reasons.push('Tags match your search');
    }
  } else {
    reasons.push('General recommendation');
  }

  // Soil compatibility
  if (env.soilType && species.soilType) {
    if (species.soilType.toLowerCase() === env.soilType.toLowerCase()) {
      score += 0.15;
      reasons.push(`Ideal for ${env.soilType} soil`);
    } else {
      score -= 0.1;
      reasons.push(`Prefers ${species.soilType} soil`);
    }
  }

  // pH compatibility
  if (env.phMin != null && env.phMax != null && species.phMin != null && species.phMax != null) {
    const overlapMin = Math.max(Number(env.phMin), Number(species.phMin));
    const overlapMax = Math.min(Number(env.phMax), Number(species.phMax));
    if (overlapMin <= overlapMax) {
      score += 0.1;
      reasons.push('pH range is compatible');
    } else {
      score -= 0.1;
      reasons.push(`Prefers pH ${species.phMin}–${species.phMax}`);
    }
  }

  // Light compatibility
  if (env.lightCondition && species.lightPreference) {
    if (species.lightPreference.toLowerCase() === env.lightCondition.toLowerCase()) {
      score += 0.15;
      reasons.push(`Thrives in ${env.lightCondition} light`);
    } else {
      score -= 0.05;
      reasons.push(`Prefers ${species.lightPreference} light`);
    }
  }

  return { score: Math.max(0, Math.min(1, score)), reasons };
}

// POST /plant-suggestions/search
router.post('/search', async (req: Request, res: Response) => {
  try {
    const body = req.body as SuggestionRequest;
    const pageSize = Math.min(body.pageSize || 10, 50);
    const cursor = body.cursor;

    // Build environment context from areaId or override
    let env: EnvironmentOverride = {};
    if (body.environmentOverride) {
      env = body.environmentOverride;
    } else if (body.areaId) {
      const deviceId = req.headers['x-device-id'] as string;
      if (deviceId) {
        const area = await areaRepo().findOne({
          where: { id: body.areaId, deviceId },
        });
        if (area) {
          env = {
            soilType: area.soilType,
            phMin: area.phMin ? Number(area.phMin) : undefined,
            phMax: area.phMax ? Number(area.phMax) : undefined,
            lightCondition: area.lightCondition,
          };
        }
      }
    }

    // Fetch all species (fine for Alpha1 catalog size)
    const allSpecies = await speciesRepo().find();

    // Score and rank
    let scored = allSpecies.map((species) => {
      const { score, reasons } = computeMatchScore(species, env, body.queryText);
      return { species, score, reasons };
    });

    // Filter by text if provided (must have some relevance)
    if (body.queryText) {
      const q = body.queryText.toLowerCase();
      scored = scored.filter(({ species }) => {
        return (
          species.commonName.toLowerCase().includes(q) ||
          species.scientificName.toLowerCase().includes(q) ||
          species.shortDescription?.toLowerCase().includes(q) ||
          species.tags?.some((t) => t.toLowerCase().includes(q))
        );
      });
    }

    // Sort by score descending
    scored.sort((a, b) => b.score - a.score);

    // Cursor-based pagination (cursor = index offset)
    const startIndex = cursor ? parseInt(cursor, 10) : 0;
    const page = scored.slice(startIndex, startIndex + pageSize + 1);
    const hasMore = page.length > pageSize;
    const items = hasMore ? page.slice(0, pageSize) : page;
    const nextCursor = hasMore ? String(startIndex + pageSize) : undefined;

    const suggestions: PlantSuggestion[] = items.map(({ species, score, reasons }) => ({
      speciesId: species.id,
      displayName: species.commonName,
      scientificName: species.scientificName,
      shortDescription: species.shortDescription || null,
      matchScore: Math.round(score * 100) / 100,
      matchReasons: reasons,
      soilType: species.soilType || null,
      phMin: species.phMin != null ? Number(species.phMin) : null,
      phMax: species.phMax != null ? Number(species.phMax) : null,
      lightPreference: species.lightPreference || null,
    }));

    return res.json({ items: suggestions, nextCursor });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
