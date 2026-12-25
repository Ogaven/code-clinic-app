import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import jwt from 'jsonwebtoken'
import cookieParser from 'cookie-parser'

vi.mock('../lib/prisma', () => ({ prisma: { user: { findUnique: vi.fn() }, appSetting: { findUnique: vi.fn() } } }))
vi.mock('../lib/tokenBlacklist', () => ({ isTokenBlacklisted: async () => false }))
import router, { canManageQuickBooks } from '../routes/quickbooks'

let server: Server
let base: string
beforeAll(async () => {
  const app = express()
  app.use(cookieParser(), express.json(), router)
  await new Promise<void>(resolve => { server = app.listen(0,'127.0.0.1',resolve) })
  base = 'http://127.0.0.1:' + (server.address() as {port:number}).port
})
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })

describe('QuickBooks access control', () => {
  it('allows only financial roles', () => {
    expect(canManageQuickBooks('ADMIN')).toBe(true)
    expect(canManageQuickBooks('ACCOUNTS')).toBe(true)
    for (const role of ['RECEPTIONIST','DOCTOR','DEVELOPER',null]) expect(canManageQuickBooks(role)).toBe(false)
  })
  it('blocks financial reads and writes for other staff, without contacting QuickBooks', async () => {
    const secret = process.env.JWT_SECRET || 'test-jwt-secret-minimum-32-characters-long'
    process.env.JWT_SECRET = secret
    for (const role of ['RECEPTIONIST','DOCTOR','DEVELOPER']) {
      const token = jwt.sign({id:'synthetic',role},secret)
      for (const [method,path] of [['GET','/status'],['GET','/payments'],['POST','/sync'],['POST','/disconnect']]) {
        expect((await fetch(base+path,{method,headers:{Authorization:'Bearer '+token}})).status).toBe(403)
      }
      expect((await fetch(base+'/connect',{headers:{Cookie:'cc_token='+token},redirect:'manual'})).status).toBe(403)
    }
  })
  it('does not accept an application JWT in the connect URL', async () => {
    const token = jwt.sign({id:'synthetic',role:'ADMIN'},process.env.JWT_SECRET!)
    expect((await fetch(base+'/connect?token='+token,{redirect:'manual'})).status).toBe(403)
  })
})
