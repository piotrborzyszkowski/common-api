/**
 * Template rating routes (v1).
 *
 * Route namespace: mounted at /v1/template-ratings by app.ts.
 *
 * The Bread Baking Assistant app calls this once per matching template version
 * after a bake. All endpoints here share the app-auth middleware applied below;
 * add future rating-related handlers (e.g. aggregate reads) to this router.
 */
import { Router, Request, Response } from 'express';
import { appAuthMiddleware } from '../../middleware/appAuth';
import { optionalCognitoAuth } from '../../middleware/cognitoAuth';
import { requireEntitlement } from '../../middleware/entitlement';
import { asyncHandler } from '../../errors';
import { loadConfig } from '../../config';
import { parseTemplateRating } from '../../models/templateRating';
import { submitRating } from '../../services/ratingService';

const router = Router();

// All rating endpoints require a valid app key. A Cognito access token, when
// also presented, adds user identity and is gated on the 'baking' entitlement.
router.use(appAuthMiddleware);
router.use(optionalCognitoAuth);
router.use(requireEntitlement('baking'));

// POST /v1/template-ratings
// Body: { templateId, version, rating, comment?, bakeId? }
router.post(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const { maxCommentLength } = loadConfig();
    const input = parseTemplateRating(req.body, maxCommentLength);

    const record = await submitRating(input);
    res.status(201).json(record);
  }),
);

export default router;
