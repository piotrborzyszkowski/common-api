import { Router, Request, Response } from 'express';
import { AppDataSource } from '../config/database';
import { Plant } from '../entities/Plant';
import { PlantSpecies } from '../entities/PlantSpecies';
import { Area } from '../entities/Area';
import { deviceIdMiddleware } from '../middleware/deviceId';

const router = Router();
router.use(deviceIdMiddleware);

const plantRepo = () => AppDataSource.getRepository(Plant);
const speciesRepo = () => AppDataSource.getRepository(PlantSpecies);
const areaRepo = () => AppDataSource.getRepository(Area);

// POST /plants
router.post('/', async (req: Request, res: Response) => {
  try {
    const { nickname, notes, speciesId, areaId, status } = req.body;
    if (!nickname) {
      return res.status(400).json({ error: 'nickname is required' });
    }

    if (areaId) {
      const area = await areaRepo().findOne({ where: { id: areaId, deviceId: req.deviceId } });
      if (!area) {
        return res.status(400).json({ error: 'Area not found' });
      }
    }

    if (speciesId) {
      const species = await speciesRepo().findOne({ where: { id: speciesId } });
      if (!species) {
        return res.status(400).json({ error: 'Species not found' });
      }
    }

    const plant = plantRepo().create({
      deviceId: req.deviceId,
      nickname,
      notes,
      speciesId,
      areaId,
      status: status || 'planned',
    });

    const saved = await plantRepo().save(plant);
    return res.status(201).json(saved);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /plants
router.get('/', async (req: Request, res: Response) => {
  try {
    const where: Record<string, unknown> = { deviceId: req.deviceId };
    if (req.query.status) {
      where.status = req.query.status;
    }

    const plants = await plantRepo().find({
      where,
      order: { createdAt: 'DESC' },
    });
    return res.json(plants);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /plants/:plantId
router.get('/:plantId', async (req: Request, res: Response) => {
  try {
    const plant = await plantRepo().findOne({
      where: { id: req.params.plantId, deviceId: req.deviceId },
    });

    if (!plant) {
      return res.status(404).json({ error: 'Plant not found' });
    }

    let species = null;
    if (plant.speciesId) {
      species = await speciesRepo().findOne({ where: { id: plant.speciesId } });
    }

    return res.json({ plant, species });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /plants/:plantId
router.patch('/:plantId', async (req: Request, res: Response) => {
  try {
    const plant = await plantRepo().findOne({
      where: { id: req.params.plantId, deviceId: req.deviceId },
    });

    if (!plant) {
      return res.status(404).json({ error: 'Plant not found' });
    }

    const allowedFields = ['nickname', 'notes', 'areaId', 'speciesId'];
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        (plant as unknown as Record<string, unknown>)[field] = req.body[field];
      }
    }

    const updated = await plantRepo().save(plant);
    return res.json(updated);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /plants/:plantId/mark-planted (idempotent)
router.post('/:plantId/mark-planted', async (req: Request, res: Response) => {
  try {
    const plant = await plantRepo().findOne({
      where: { id: req.params.plantId, deviceId: req.deviceId },
    });

    if (!plant) {
      return res.status(404).json({ error: 'Plant not found' });
    }

    // Idempotent: if already planted, just return it
    if (plant.status === 'planted') {
      return res.json(plant);
    }

    if (plant.status === 'removed') {
      return res.status(400).json({ error: 'Cannot mark a removed plant as planted' });
    }

    plant.status = 'planted';
    plant.plantedAt = new Date();
    const updated = await plantRepo().save(plant);
    return res.json(updated);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
