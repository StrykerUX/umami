import { describe, expect, test, vi } from 'vitest';

vi.mock('@/lib/prisma', () => ({ default: { client: {} } }));

process.env.APP_SECRET ??= 'test-secret-for-audit-0123456789';

const { requestSource } = await import('../lib/audit');
const { createSecureToken } = await import('@/lib/jwt');
const { secret } = await import('@/lib/crypto');

const GRANT = '33333333-3333-4333-8333-333333333333';
const req = (auth?: string) =>
  new Request('http://x/', { headers: auth ? { authorization: auth } : {} });

describe('requestSource', () => {
  test('OAuth sessions carry the grant claim; other tokens are sessions', () => {
    const oauth = createSecureToken({ userId: 'u', agid: GRANT }, secret());
    const session = createSecureToken({ userId: 'u' }, secret());
    expect(requestSource(req(`Bearer ${oauth}`))).toEqual({ via: 'oauth', grantId: GRANT });
    expect(requestSource(req(`Bearer ${session}`))).toEqual({ via: 'session', grantId: null });
    expect(requestSource(req())).toEqual({ via: 'session', grantId: null });
  });

  test('a forged claim without the server secret is not trusted', () => {
    const forged = createSecureToken({ userId: 'u', agid: GRANT }, 'other-secret-0123456789abcdef');
    expect(requestSource(req(`Bearer ${forged}`)).via).toBe('session');
  });

  test('API keys are detected by prefix', () => {
    expect(requestSource(req('Bearer umami_abc123')).via).toBe('api_key');
  });
});
