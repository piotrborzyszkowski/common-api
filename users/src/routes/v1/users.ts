import { Router, Request, Response } from 'express';
import * as cognito from '../../services/cognitoService';
import { getEntitlements } from '../../services/entitlementService';
import { cognitoAuthMiddleware } from '../../middleware/cognitoAuth';
import { handleCognitoError } from './errors';

const router = Router();
router.use(cognitoAuthMiddleware);

// GET /users/me
router.get('/me', async (req: Request, res: Response) => {
  try {
    const profile = await cognito.getProfile(req.accessToken);
    return res.json(profile);
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// PATCH /users/me — only mutable, user-editable attributes are accepted
router.patch('/me', async (req: Request, res: Response) => {
  const { name } = req.body ?? {};
  if (name === undefined) {
    return res.status(400).json({ error: 'Nothing to update — supported fields: name' });
  }
  if (typeof name !== 'string' || name.length === 0 || name.length > 256) {
    return res.status(400).json({ error: 'name must be a non-empty string (max 256 chars)' });
  }

  try {
    await cognito.updateProfile(req.accessToken, { name });
    const profile = await cognito.getProfile(req.accessToken);
    return res.json(profile);
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// DELETE /users/me — permanently deletes the Cognito account
router.delete('/me', async (req: Request, res: Response) => {
  try {
    await cognito.deleteAccount(req.accessToken);
    return res.status(204).send();
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// GET /users/me/entitlements — which products this user may use
router.get('/me/entitlements', async (req: Request, res: Response) => {
  try {
    const entitlements = await getEntitlements(req.userId);
    return res.json(entitlements);
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

export default router;
