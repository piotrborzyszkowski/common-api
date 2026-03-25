import { Router, Request, Response } from 'express';
import { AppDataSource } from '../config/database';
import { Area } from '../entities/Area';
import { Plant } from '../entities/Plant';
import { deviceIdMiddleware } from '../middleware/deviceId';

const router = Router();
router.use(deviceIdMiddleware);

const areaRepo = () => AppDataSource.getRepository(Area);
const plantRepo = () => AppDataSource.getRepository(Plant);

// POST /areas
router.post('/', async (req: Request, res: Response) => {
  try {
    const { name, description, location, soilType, phMin, phMax, lightCondition } = req.body;
    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }

    const area = areaRepo().create({
      deviceId: req.deviceId,
      name,
      description,
      location,
      soilType,
      phMin,
      phMax,
      lightCondition,
    });

    const saved = await areaRepo().save(area);
    return res.status(201).json(saved);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /areas
router.get('/', async (req: Request, res: Response) => {
  try {
    const areas = await areaRepo().find({
      where: { deviceId: req.deviceId, archived: false },
      order: { createdAt: 'DESC' },
    });
    return res.json(areas);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /areas/:areaId
router.get('/:areaId', async (req: Request, res: Response) => {
  try {
    const area = await areaRepo().findOne({
      where: { id: req.params.areaId, deviceId: req.deviceId },
    });

    if (!area) {
      return res.status(404).json({ error: 'Area not found' });
    }

    const includePlants = req.query.includePlants === 'true';
    if (includePlants) {
      const plantWhere: Record<string, unknown> = {
        areaId: area.id,
        deviceId: req.deviceId,
      };
      if (req.query.plantStatus) {
        plantWhere.status = req.query.plantStatus;
      }
      const plants = await plantRepo().find({ where: plantWhere });
      return res.json({ ...area, plants });
    }

    return res.json(area);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /areas/:areaId
router.patch('/:areaId', async (req: Request, res: Response) => {
  try {
    const area = await areaRepo().findOne({
      where: { id: req.params.areaId, deviceId: req.deviceId },
    });

    if (!area) {
      return res.status(404).json({ error: 'Area not found' });
    }

    const allowedFields = ['name', 'description', 'location', 'soilType', 'phMin', 'phMax', 'lightCondition'];
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        (area as unknown as Record<string, unknown>)[field] = req.body[field];
      }
    }

    const updated = await areaRepo().save(area);
    return res.json(updated);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /areas/:areaId/archive
router.post('/:areaId/archive', async (req: Request, res: Response) => {
  try {
    const area = await areaRepo().findOne({
      where: { id: req.params.areaId, deviceId: req.deviceId },
    });

    if (!area) {
      return res.status(404).json({ error: 'Area not found' });
    }

    area.archived = true;
    const updated = await areaRepo().save(area);
    return res.json(updated);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
