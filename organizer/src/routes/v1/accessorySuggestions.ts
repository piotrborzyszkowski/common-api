/**
 * Organizer accessory-suggestion routes (v1).
 *
 * Route namespace: mounted at /v1/organizer by app.ts.
 *
 * POST /v1/organizer/accessory-suggestions returns up to N obvious complementary
 * shopping suggestions for an organizer item, as a plain array of {label,url}.
 *
 * Gating: the endpoint shares the app-auth + rate-limit middleware, and is then
 * guarded by the API-side feature flag OrganizerAccessorySuggestionsEnabled.
 * When the flag is OFF the handler returns a typed `feature_disabled` (403)
 * response WITHOUT running any cache lookup or LLM generation — the disabled
 * behavior is stable and explicit so clients can detect availability.
 */
import { Router, Request, Response } from 'express';
import { appAuthMiddleware } from '../../middleware/appAuth';
import { optionalCognitoAuth } from '../../middleware/cognitoAuth';
import { requireEntitlement } from '../../middleware/entitlement';
import { rateLimitMiddleware } from '../../middleware/rateLimit';
import { ApiError, asyncHandler } from '../../errors';
import { getFlag } from '../../services/featureFlags';
import { parseAccessorySuggestionsRequest } from '../../models/accessorySuggestions';
import { generateAccessorySuggestions } from '../../services/accessorySuggestionService';
import * as metrics from '../../services/metrics';
import { logger } from '../../config/logger';

const router = Router();

// All organizer endpoints require a valid app key, then rate-limit per key.
// A Cognito access token, when also presented, adds user identity and is gated
// on the 'organizer' entitlement.
router.use(appAuthMiddleware);
router.use(rateLimitMiddleware);
router.use(optionalCognitoAuth);
router.use(requireEntitlement('organizer'));

// POST /v1/organizer/accessory-suggestions
// Body: { itemName, brand?, category?, tags?, locale?, marketplace? }
router.post(
  '/accessory-suggestions',
  asyncHandler(async (req: Request, res: Response) => {
    // Feature flag first: when disabled, do not parse, look up cache, or call
    // the LLM — return the stable typed feature-disabled response.
    if (!getFlag('OrganizerAccessorySuggestionsEnabled')) {
      metrics.increment('accessory.requests.blocked', { reason: 'feature_disabled' });
      logger.info('accessory_suggestions_disabled', { flagEnabled: false });
      throw ApiError.featureDisabled('Accessory suggestions are not enabled');
    }

    const parsed = parseAccessorySuggestionsRequest(req.body);
    const response = await generateAccessorySuggestions(parsed);
    res.status(200).json(response);
  }),
);

export default router;
