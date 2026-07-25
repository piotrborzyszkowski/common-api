import {
  SignUpCommand,
  ConfirmSignUpCommand,
  ResendConfirmationCodeCommand,
  InitiateAuthCommand,
  GlobalSignOutCommand,
  ForgotPasswordCommand,
  ConfirmForgotPasswordCommand,
  GetUserCommand,
  UpdateUserAttributesCommand,
  DeleteUserCommand,
  AttributeType,
} from '@aws-sdk/client-cognito-identity-provider';
import { getCognitoClient, getClientId } from '../config/cognito';

export interface AuthTokens {
  accessToken: string;
  idToken?: string;
  refreshToken?: string;
  expiresIn?: number;
  tokenType?: string;
}

export interface UserProfile {
  userId: string;
  email?: string;
  emailVerified: boolean;
  name?: string;
}

export interface RegistrationResult {
  userId?: string;
  confirmed: boolean;
}

function toAttributes(attrs: Record<string, string | undefined>): AttributeType[] {
  return Object.entries(attrs)
    .filter(([, value]) => value !== undefined)
    .map(([Name, Value]) => ({ Name, Value }));
}

export async function register(
  email: string,
  password: string,
  name?: string,
): Promise<RegistrationResult> {
  const result = await getCognitoClient().send(
    new SignUpCommand({
      ClientId: getClientId(),
      Username: email,
      Password: password,
      UserAttributes: toAttributes({ email, name }),
    }),
  );
  return { userId: result.UserSub, confirmed: result.UserConfirmed ?? false };
}

export async function confirmRegistration(email: string, code: string): Promise<void> {
  await getCognitoClient().send(
    new ConfirmSignUpCommand({
      ClientId: getClientId(),
      Username: email,
      ConfirmationCode: code,
    }),
  );
}

export async function resendConfirmationCode(email: string): Promise<void> {
  await getCognitoClient().send(
    new ResendConfirmationCodeCommand({
      ClientId: getClientId(),
      Username: email,
    }),
  );
}

function toTokens(result: {
  AuthenticationResult?: {
    AccessToken?: string;
    IdToken?: string;
    RefreshToken?: string;
    ExpiresIn?: number;
    TokenType?: string;
  };
}): AuthTokens {
  const auth = result.AuthenticationResult;
  if (!auth?.AccessToken) {
    // e.g. a challenge response (MFA, NEW_PASSWORD_REQUIRED) — not supported yet
    throw Object.assign(new Error('Authentication did not return tokens'), {
      name: 'UnsupportedAuthChallengeError',
    });
  }
  return {
    accessToken: auth.AccessToken,
    idToken: auth.IdToken,
    refreshToken: auth.RefreshToken,
    expiresIn: auth.ExpiresIn,
    tokenType: auth.TokenType,
  };
}

export async function login(email: string, password: string): Promise<AuthTokens> {
  const result = await getCognitoClient().send(
    new InitiateAuthCommand({
      ClientId: getClientId(),
      AuthFlow: 'USER_PASSWORD_AUTH',
      AuthParameters: { USERNAME: email, PASSWORD: password },
    }),
  );
  return toTokens(result);
}

export async function refresh(refreshToken: string): Promise<AuthTokens> {
  const result = await getCognitoClient().send(
    new InitiateAuthCommand({
      ClientId: getClientId(),
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      AuthParameters: { REFRESH_TOKEN: refreshToken },
    }),
  );
  return toTokens(result);
}

export async function logout(accessToken: string): Promise<void> {
  await getCognitoClient().send(new GlobalSignOutCommand({ AccessToken: accessToken }));
}

export async function forgotPassword(email: string): Promise<void> {
  await getCognitoClient().send(
    new ForgotPasswordCommand({
      ClientId: getClientId(),
      Username: email,
    }),
  );
}

export async function confirmForgotPassword(
  email: string,
  code: string,
  newPassword: string,
): Promise<void> {
  await getCognitoClient().send(
    new ConfirmForgotPasswordCommand({
      ClientId: getClientId(),
      Username: email,
      ConfirmationCode: code,
      Password: newPassword,
    }),
  );
}

export async function getProfile(accessToken: string): Promise<UserProfile> {
  const result = await getCognitoClient().send(new GetUserCommand({ AccessToken: accessToken }));
  const attrs = new Map((result.UserAttributes ?? []).map((a) => [a.Name, a.Value]));
  return {
    userId: attrs.get('sub') ?? result.Username ?? '',
    email: attrs.get('email'),
    emailVerified: attrs.get('email_verified') === 'true',
    name: attrs.get('name'),
  };
}

export async function updateProfile(
  accessToken: string,
  updates: { name?: string },
): Promise<void> {
  await getCognitoClient().send(
    new UpdateUserAttributesCommand({
      AccessToken: accessToken,
      UserAttributes: toAttributes({ name: updates.name }),
    }),
  );
}

export async function deleteAccount(accessToken: string): Promise<void> {
  await getCognitoClient().send(new DeleteUserCommand({ AccessToken: accessToken }));
}
