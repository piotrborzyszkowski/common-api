import { Router, Request, Response } from 'express';
import * as dynamo from '../../services/dynamoService';

const router = Router();

// GET /species — no auth required (public catalog)
router.get('/', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string, 10) || 20, 100);
    const cursor = req.query.cursor as string | undefined;
    const search = req.query.search as string | undefined;

    const result = await dynamo.listSpecies(search, limit, cursor);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /species/:speciesId
router.get('/:speciesId', async (req: Request, res: Response) => {
  try {
    const species = await dynamo.getSpecies(req.params.speciesId);
    if (!species) {
      return res.status(404).json({ error: 'Species not found' });
    }
    return res.json(species);
  } catch (err) {
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
