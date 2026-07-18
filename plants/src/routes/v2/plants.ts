import { Router, Request, Response } from 'express';
import { cognitoAuthMiddleware } from '../../middleware/cognitoAuth';
import { requireEntitlement } from '../../middleware/entitlement';
import * as dynamo from '../../services/dynamoService';

const router = Router();
router.use(cognitoAuthMiddleware);
router.use(requireEntitlement('plants'));

// POST /plants
router.post('/', async (req: Request, res: Response) => {
  try {
    const { nickname, notes, speciesId, areaId, status } = req.body;
    if (!nickname) {
      return res.status(400).json({ error: 'nickname is required' });
    }

    // Validate area exists and belongs to user
    if (areaId) {
      const area = await dynamo.getArea(req.userId, areaId);
      if (!area) {
        return res.status(400).json({ error: 'Area not found' });
      }
    }

    // Validate species exists
    if (speciesId) {
      const species = await dynamo.getSpecies(speciesId);
      if (!species) {
        return res.status(400).json({ error: 'Species not found' });
      }
    }

    const plant = await dynamo.createPlant(req.userId, {
      nickname,
      notes,
      speciesId,
      areaId,
      status: status || 'planned',
    });

    return res.status(201).json(plant);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /plants
router.get('/', async (req: Request, res: Response) => {
  try {
    const plants = await dynamo.listPlants(req.userId, req.query.status as string | undefined);
    return res.json(plants);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /plants/:plantId
router.get('/:plantId', async (req: Request, res: Response) => {
  try {
    const plant = await dynamo.getPlant(req.userId, req.params.plantId);
    if (!plant) {
      return res.status(404).json({ error: 'Plant not found' });
    }

    let species = null;
    if (plant.speciesId) {
      species = await dynamo.getSpecies(plant.speciesId);
    }

    return res.json({ plant, species });
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /plants/:plantId
router.patch('/:plantId', async (req: Request, res: Response) => {
  try {
    const updated = await dynamo.updatePlant(req.userId, req.params.plantId, req.body);
    if (!updated) {
      return res.status(404).json({ error: 'Plant not found' });
    }
    return res.json(updated);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /plants/:plantId/mark-planted
router.post('/:plantId/mark-planted', async (req: Request, res: Response) => {
  try {
    const plant = await dynamo.getPlant(req.userId, req.params.plantId);
    if (!plant) {
      return res.status(404).json({ error: 'Plant not found' });
    }

    if (plant.status === 'planted') {
      return res.json(plant);
    }

    if (plant.status === 'removed') {
      return res.status(400).json({ error: 'Cannot mark a removed plant as planted' });
    }

    const updated = await dynamo.markPlantPlanted(req.userId, req.params.plantId);
    return res.json(updated);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
