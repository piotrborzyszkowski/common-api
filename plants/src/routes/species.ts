import { Router, Request, Response } from 'express';
import { AppDataSource } from '../config/database';
import { PlantSpecies } from '../entities/PlantSpecies';
import { ILike } from 'typeorm';

const router = Router();

const speciesRepo = () => AppDataSource.getRepository(PlantSpecies);

// GET /species?search=...&limit=...&cursor=...
router.get('/', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string, 10) || 20, 100);
    const cursor = req.query.cursor as string | undefined;
    const search = req.query.search as string | undefined;

    const qb = speciesRepo()
      .createQueryBuilder('s')
      .orderBy('s.commonName', 'ASC')
      .take(limit + 1);

    if (cursor) {
      qb.andWhere('s.id > :cursor', { cursor });
    }

    if (search) {
      qb.andWhere(
        '(s.commonName ILIKE :search OR s.scientificName ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    const results = await qb.getMany();
    const hasMore = results.length > limit;
    const items = hasMore ? results.slice(0, limit) : results;
    const nextCursor = hasMore ? items[items.length - 1].id : undefined;

    return res.json({ items, nextCursor });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /species/:speciesId
router.get('/:speciesId', async (req: Request, res: Response) => {
  try {
    const species = await speciesRepo().findOne({
      where: { id: req.params.speciesId },
    });

    if (!species) {
      return res.status(404).json({ error: 'Species not found' });
    }

    return res.json(species);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
