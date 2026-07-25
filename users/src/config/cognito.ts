import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';

export function getClientId(): string {
  const clientId = process.env.COGNITO_CLIENT_ID;
  if (!clientId) {
    throw new Error('COGNITO_CLIENT_ID must be set');
  }
  return clientId;
}

let client: CognitoIdentityProviderClient | null = null;

export function getCognitoClient(): CognitoIdentityProviderClient {
  if (!client) {
    client = new CognitoIdentityProviderClient({
      region: process.env.COGNITO_REGION || process.env.AWS_REGION || 'us-east-1',
    });
  }
  return client;
}

/**
 * Reset the client — used in tests to allow re-initialization.
 */
export function resetCognitoClient(): void {
  client = null;
}
