import { Request, Response } from 'express';
import { requireEntitlement } from '../src/middleware/entitlement';

function makeReq(claims?: Record<string, unknown>): Request {
  return { userId: 'user-001', tokenClaims: claims } as unknown as Request;
}

function makeRes() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

const middleware = requireEntitlement('plants');

afterEach(() => {
  delete process.env.ENFORCE_ENTITLEMENTS;
});

describe('requireEntitlement (enforcement off — default)', () => {
  it('lets a user without the entitlement through', () => {
    const req = makeReq({});
    const next = jest.fn();

    middleware(req, makeRes(), next);

    expect(next).toHaveBeenCalled();
    expect(req.entitlements).toEqual([]);
  });

  it('parses the custom:entitlements claim onto the request', () => {
    const req = makeReq({ 'custom:entitlements': 'plants,chores' });
    const next = jest.fn();

    middleware(req, makeRes(), next);

    expect(next).toHaveBeenCalled();
    expect(req.entitlements).toEqual(['plants', 'chores']);
  });
});

describe('requireEntitlement (ENFORCE_ENTITLEMENTS=true)', () => {
  beforeEach(() => {
    process.env.ENFORCE_ENTITLEMENTS = 'true';
  });

  it('rejects a user without the entitlement with 403', () => {
    const res = makeRes();
    const next = jest.fn();

    middleware(makeReq({ 'custom:entitlements': 'chores' }), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'Not entitled to this product', required: 'plants' });
  });

  it('rejects a token with no entitlements claim', () => {
    const res = makeRes();
    const next = jest.fn();

    middleware(makeReq(undefined), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  it('lets an entitled user through', () => {
    const next = jest.fn();

    middleware(makeReq({ 'custom:entitlements': 'plants chores' }), makeRes(), next);

    expect(next).toHaveBeenCalled();
  });
});
