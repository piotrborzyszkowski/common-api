import { Router, Request, Response } from 'express';
import { cognitoAuthMiddleware } from '../../middleware/cognitoAuth';
import { requireEntitlement } from '../../middleware/entitlement';
import * as dynamo from '../../services/dynamoService';

const router = Router();
router.use(cognitoAuthMiddleware);
router.use(requireEntitlement('plants'));

// POST /areas
router.post('/', async (req: Request, res: Response) => {
  try {
    const { name, description, location, soilType, slope, phMin, phMax, lightCondition } = req.body;
    if (!name) {
      return res.status(400).json({ error: 'name is required' });
    }

    const area = await dynamo.createArea(req.userId, {
      name,
      description,
      location,
      soilType,
      slope,
      phMin,
      phMax,
      lightCondition,
    });

    return res.status(201).json(area);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /areas
router.get('/', async (req: Request, res: Response) => {
  try {
    const areas = await dynamo.listAreas(req.userId);
    return res.json(areas);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /areas/:areaId
router.get('/:areaId', async (req: Request, res: Response) => {
  try {
    const area = await dynamo.getArea(req.userId, req.params.areaId);
    if (!area) {
      return res.status(404).json({ error: 'Area not found' });
    }

    const includePlants = req.query.includePlants === 'true';
    if (includePlants) {
      const plants = await dynamo.listPlants(req.userId, req.query.plantStatus as string | undefined);
      const areaPlants = plants.filter((p) => p.areaId === area.areaId);
      return res.json({ ...area, plants: areaPlants });
    }

    return res.json(area);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /areas/:areaId
router.patch('/:areaId', async (req: Request, res: Response) => {
  try {
    const updated = await dynamo.updateArea(req.userId, req.params.areaId, req.body);
    if (!updated) {
      return res.status(404).json({ error: 'Area not found' });
    }
    return res.json(updated);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /areas/:areaId/archive
router.post('/:areaId/archive', async (req: Request, res: Response) => {
  try {
    const archived = await dynamo.archiveArea(req.userId, req.params.areaId);
    if (!archived) {
      return res.status(404).json({ error: 'Area not found' });
    }
    return res.json(archived);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
