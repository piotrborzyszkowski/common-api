import { FastifyRequest, FastifyReply } from 'fastify';
import jwt, { JwtHeader, SigningKeyCallback } from 'jsonwebtoken';
import jwksRsa from 'jwks-rsa';
import { loadConfig } from '../config';

declare module 'fastify' {
  interface FastifyRequest {
    userId: string;
    familyId?: string;
    /** Raw access-token claims, used by requireEntitlement. */
    tokenClaims?: Record<string, unknown>;
    /** Products the user is entitled to, parsed from the access token. */
    entitlements?: string[];
  }
}

let jwksClient: jwksRsa.JwksClient;

function getJwksClient(): jwksRsa.JwksClient {
  if (!jwksClient) {
    const config = loadConfig();
    jwksClient = jwksRsa({
      jwksUri: config.cognito.jwksUrl,
      cache: true,
      cacheMaxEntries: 5,
      cacheMaxAge: 600000, // 10 minutes
    });
  }
  return jwksClient;
}

function getSigningKey(header: JwtHeader, callback: SigningKeyCallback): void {
  getJwksClient().getSigningKey(header.kid, (err, key) => {
    if (err) {
      callback(err);
      return;
    }
    const signingKey = key?.getPublicKey();
    callback(null, signingKey);
  });
}

function verifyToken(token: string): Promise<jwt.JwtPayload> {
  const config = loadConfig();
  const issuer = `https://cognito-idp.${config.awsRegion}.amazonaws.com/${config.cognito.userPoolId}`;

  return new Promise((resolve, reject) => {
    jwt.verify(
      token,
      getSigningKey,
      {
        issuer,
        algorithms: ['RS256'],
      },
      (err, decoded) => {
        if (err) {
          reject(err);
          return;
        }

        const payload = decoded as jwt.JwtPayload;

        if (payload.token_use !== 'access') {
          reject(new Error('Invalid token_use: expected access token'));
          return;
        }

        resolve(payload);
      }
    );
  });
}

export async function cognitoAuthHook(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const authHeader = request.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    reply.code(401).send({ error: 'Missing or invalid Authorization header' });
    return;
  }

  const token = authHeader.slice(7);

  try {
    const payload = await verifyToken(token);
    request.userId = payload.sub as string;
    request.tokenClaims = payload as Record<string, unknown>;
  } catch (err) {
    request.log.warn({ err }, 'JWT verification failed');
    reply.code(401).send({ error: 'Invalid or expired token' });
  }
}
