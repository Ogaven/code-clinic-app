import { describe, expect, it, vi } from 'vitest'
import jwt from 'jsonwebtoken'

vi.mock('../lib/tokenBlacklist', () => ({ isTokenBlacklisted: async () => false }))
process.env.JWT_SECRET = 'synthetic-test-secret'

async function call(token: string) {
  const { requireAuth } = await import('../middleware/auth')
  let status = 200; let nextCalled = false
  const res: any = { status(c: number) { status = c; return this }, json() { return this } }
  await requireAuth({ headers: { authorization: `Bearer ${token}` } } as any, res, () => { nextCalled = true })
  return { status, nextCalled }
}

describe('requireAuth accepts only completed sign-ins', () => {
  it('accepts a normal access token', async () => {
    expect(await call(jwt.sign({ id: 'u1', role: 'ADMIN', email: 'a@x' }, 'synthetic-test-secret'))).toEqual({ status: 200, nextCalled: true })
  })
  it('rejects the 2FA step token (password only)', async () => {
    expect(await call(jwt.sign({ id: 'u1', step: '2fa' }, 'synthetic-test-secret'))).toEqual({ status: 401, nextCalled: false })
  })
  it('rejects tokens without a role or with any step claim', async () => {
    expect((await call(jwt.sign({ id: 'u1' }, 'synthetic-test-secret'))).status).toBe(401)
    expect((await call(jwt.sign({ id: 'u1', role: 'ADMIN', step: 'x' }, 'synthetic-test-secret'))).status).toBe(401)
  })
})
