import request from 'supertest';

process.env.COGNITO_USER_POOL_ID = 'us-east-1_test';
process.env.COGNITO_CLIENT_ID = 'test-client-id';

// Mock the Cognito JWT verifier (same pattern as the other services)
jest.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: {
    create: () => ({
      verify: async (token: string) => {
        if (token === 'valid-token-user-1') {
          return { sub: 'user-001', token_use: 'access' };
        }
        throw new Error('Invalid token');
      },
    }),
  },
}));

// Mock the Cognito Identity Provider client — commands stay real so the
// service under test builds genuine command objects; only `send` is faked.
const sendMock = jest.fn();
jest.mock('@aws-sdk/client-cognito-identity-provider', () => {
  const actual = jest.requireActual('@aws-sdk/client-cognito-identity-provider');
  return {
    ...actual,
    CognitoIdentityProviderClient: jest.fn(() => ({ send: sendMock })),
  };
});

import app from '../src/app';

function cognitoError(name: string): Error {
  return Object.assign(new Error(name), { name });
}

beforeEach(() => {
  sendMock.mockReset();
});

describe('health', () => {
  it('GET /health returns ok without auth', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});

describe('POST /v1/auth/register', () => {
  it('registers a new user', async () => {
    sendMock.mockResolvedValueOnce({ UserSub: 'user-001', UserConfirmed: false });

    const res = await request(app)
      .post('/v1/auth/register')
      .send({ email: 'new@test.com', password: 'Passw0rd!', name: 'New User' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ userId: 'user-001', confirmed: false });
    const command = sendMock.mock.calls[0][0];
    expect(command.constructor.name).toBe('SignUpCommand');
    expect(command.input.Username).toBe('new@test.com');
  });

  it('rejects missing fields', async () => {
    const res = await request(app).post('/v1/auth/register').send({ email: 'new@test.com' });
    expect(res.status).toBe(400);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('maps UsernameExistsException to 409', async () => {
    sendMock.mockRejectedValueOnce(cognitoError('UsernameExistsException'));

    const res = await request(app)
      .post('/v1/auth/register')
      .send({ email: 'dupe@test.com', password: 'Passw0rd!' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('UsernameExistsException');
  });
});

describe('POST /v1/auth/confirm', () => {
  it('confirms with a valid code', async () => {
    sendMock.mockResolvedValueOnce({});

    const res = await request(app)
      .post('/v1/auth/confirm')
      .send({ email: 'new@test.com', code: '123456' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ confirmed: true });
  });

  it('maps CodeMismatchException to 400', async () => {
    sendMock.mockRejectedValueOnce(cognitoError('CodeMismatchException'));

    const res = await request(app)
      .post('/v1/auth/confirm')
      .send({ email: 'new@test.com', code: '000000' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CodeMismatchException');
  });
});

describe('POST /v1/auth/login', () => {
  it('returns tokens on success', async () => {
    sendMock.mockResolvedValueOnce({
      AuthenticationResult: {
        AccessToken: 'access',
        IdToken: 'id',
        RefreshToken: 'refresh',
        ExpiresIn: 3600,
        TokenType: 'Bearer',
      },
    });

    const res = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'user@test.com', password: 'Passw0rd!' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      accessToken: 'access',
      idToken: 'id',
      refreshToken: 'refresh',
      expiresIn: 3600,
      tokenType: 'Bearer',
    });
  });

  it('maps NotAuthorizedException to 401', async () => {
    sendMock.mockRejectedValueOnce(cognitoError('NotAuthorizedException'));

    const res = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'user@test.com', password: 'wrong' });

    expect(res.status).toBe(401);
  });

  it('maps UserNotConfirmedException to 403', async () => {
    sendMock.mockRejectedValueOnce(cognitoError('UserNotConfirmedException'));

    const res = await request(app)
      .post('/v1/auth/login')
      .send({ email: 'user@test.com', password: 'Passw0rd!' });

    expect(res.status).toBe(403);
  });
});

describe('POST /v1/auth/refresh', () => {
  it('returns fresh tokens', async () => {
    sendMock.mockResolvedValueOnce({
      AuthenticationResult: { AccessToken: 'new-access', ExpiresIn: 3600, TokenType: 'Bearer' },
    });

    const res = await request(app).post('/v1/auth/refresh').send({ refreshToken: 'refresh' });

    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBe('new-access');
    const command = sendMock.mock.calls[0][0];
    expect(command.input.AuthFlow).toBe('REFRESH_TOKEN_AUTH');
  });

  it('rejects a missing refreshToken', async () => {
    const res = await request(app).post('/v1/auth/refresh').send({});
    expect(res.status).toBe(400);
  });
});

describe('/v1/users/me', () => {
  it('requires a token', async () => {
    const res = await request(app).get('/v1/users/me');
    expect(res.status).toBe(401);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('rejects an invalid token', async () => {
    const res = await request(app)
      .get('/v1/users/me')
      .set('Authorization', 'Bearer garbage');
    expect(res.status).toBe(401);
  });

  it('returns the profile for a valid token', async () => {
    sendMock.mockResolvedValueOnce({
      Username: 'user-001',
      UserAttributes: [
        { Name: 'sub', Value: 'user-001' },
        { Name: 'email', Value: 'user1@test.com' },
        { Name: 'email_verified', Value: 'true' },
        { Name: 'name', Value: 'User One' },
      ],
    });

    const res = await request(app)
      .get('/v1/users/me')
      .set('Authorization', 'Bearer valid-token-user-1');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      userId: 'user-001',
      email: 'user1@test.com',
      emailVerified: true,
      name: 'User One',
    });
  });

  it('PATCH updates the name and returns the fresh profile', async () => {
    sendMock
      .mockResolvedValueOnce({}) // UpdateUserAttributes
      .mockResolvedValueOnce({
        Username: 'user-001',
        UserAttributes: [
          { Name: 'sub', Value: 'user-001' },
          { Name: 'email', Value: 'user1@test.com' },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'name', Value: 'Renamed' },
        ],
      });

    const res = await request(app)
      .patch('/v1/users/me')
      .set('Authorization', 'Bearer valid-token-user-1')
      .send({ name: 'Renamed' });

    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Renamed');
  });

  it('PATCH rejects an empty update', async () => {
    const res = await request(app)
      .patch('/v1/users/me')
      .set('Authorization', 'Bearer valid-token-user-1')
      .send({});
    expect(res.status).toBe(400);
  });

  it('DELETE removes the account', async () => {
    sendMock.mockResolvedValueOnce({});

    const res = await request(app)
      .delete('/v1/users/me')
      .set('Authorization', 'Bearer valid-token-user-1');

    expect(res.status).toBe(204);
    expect(sendMock.mock.calls[0][0].constructor.name).toBe('DeleteUserCommand');
  });
});

describe('GET /v1/users/me/entitlements', () => {
  it('returns the (stub) entitlement list', async () => {
    const res = await request(app)
      .get('/v1/users/me/entitlements')
      .set('Authorization', 'Bearer valid-token-user-1');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: 'user-001', entitlements: [] });
  });
});
