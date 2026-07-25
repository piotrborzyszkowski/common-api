import { Router, Request, Response } from 'express';
import * as cognito from '../../services/cognitoService';
import { cognitoAuthMiddleware } from '../../middleware/cognitoAuth';
import { handleCognitoError } from './errors';

const router = Router();

// POST /auth/register
router.post('/register', async (req: Request, res: Response) => {
  const { email, password, name } = req.body ?? {};
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }

  try {
    const result = await cognito.register(email, password, name);
    // Unconfirmed accounts must verify their email with the code Cognito sent.
    return res.status(201).json(result);
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// POST /auth/confirm
router.post('/confirm', async (req: Request, res: Response) => {
  const { email, code } = req.body ?? {};
  if (!email || !code) {
    return res.status(400).json({ error: 'email and code are required' });
  }

  try {
    await cognito.confirmRegistration(email, code);
    return res.json({ confirmed: true });
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// POST /auth/resend-confirmation
router.post('/resend-confirmation', async (req: Request, res: Response) => {
  const { email } = req.body ?? {};
  if (!email) {
    return res.status(400).json({ error: 'email is required' });
  }

  try {
    await cognito.resendConfirmationCode(email);
    return res.json({ sent: true });
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// POST /auth/login
router.post('/login', async (req: Request, res: Response) => {
  const { email, password } = req.body ?? {};
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }

  try {
    const tokens = await cognito.login(email, password);
    return res.json(tokens);
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// POST /auth/refresh
router.post('/refresh', async (req: Request, res: Response) => {
  const { refreshToken } = req.body ?? {};
  if (!refreshToken) {
    return res.status(400).json({ error: 'refreshToken is required' });
  }

  try {
    const tokens = await cognito.refresh(refreshToken);
    return res.json(tokens);
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// POST /auth/logout — revokes every session for the user (global sign-out)
router.post('/logout', cognitoAuthMiddleware, async (req: Request, res: Response) => {
  try {
    await cognito.logout(req.accessToken);
    return res.json({ loggedOut: true });
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// POST /auth/forgot-password
router.post('/forgot-password', async (req: Request, res: Response) => {
  const { email } = req.body ?? {};
  if (!email) {
    return res.status(400).json({ error: 'email is required' });
  }

  try {
    await cognito.forgotPassword(email);
    // Cognito is configured with prevent_user_existence_errors, so this
    // responds identically whether or not the account exists.
    return res.json({ sent: true });
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

// POST /auth/confirm-forgot-password
router.post('/confirm-forgot-password', async (req: Request, res: Response) => {
  const { email, code, newPassword } = req.body ?? {};
  if (!email || !code || !newPassword) {
    return res.status(400).json({ error: 'email, code and newPassword are required' });
  }

  try {
    await cognito.confirmForgotPassword(email, code, newPassword);
    return res.json({ reset: true });
  } catch (err) {
    return handleCognitoError(err, res);
  }
});

export default router;
