import { Response } from 'express';
import { logger } from '../../config/logger';

// Map Cognito SDK exception names to HTTP responses. Anything unlisted is a 500.
const COGNITO_ERROR_STATUS: Record<string, { status: number; error: string }> = {
  UsernameExistsException: { status: 409, error: 'An account with this email already exists' },
  InvalidPasswordException: { status: 400, error: 'Password does not meet the policy requirements' },
  InvalidParameterException: { status: 400, error: 'Invalid request parameters' },
  CodeMismatchException: { status: 400, error: 'Invalid verification code' },
  ExpiredCodeException: { status: 400, error: 'Verification code has expired' },
  NotAuthorizedException: { status: 401, error: 'Incorrect credentials or expired session' },
  UserNotFoundException: { status: 404, error: 'User not found' },
  UserNotConfirmedException: { status: 403, error: 'Account is not confirmed' },
  PasswordResetRequiredException: { status: 403, error: 'Password reset required' },
  TooManyRequestsException: { status: 429, error: 'Too many requests, try again later' },
  LimitExceededException: { status: 429, error: 'Too many requests, try again later' },
  UnsupportedAuthChallengeError: {
    status: 501,
    error: 'Authentication challenge flows (e.g. MFA) are not supported yet',
  },
};

export function handleCognitoError(err: unknown, res: Response): Response {
  const name = (err as Error)?.name ?? 'UnknownError';
  const mapped = COGNITO_ERROR_STATUS[name];

  if (mapped) {
    return res.status(mapped.status).json({ error: mapped.error, code: name });
  }

  logger.error('Unhandled Cognito error', { name, message: (err as Error)?.message });
  return res.status(500).json({ error: 'Internal server error' });
}
