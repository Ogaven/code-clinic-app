import { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { isTokenBlacklisted } from '../lib/tokenBlacklist'

export interface AuthUser {
  id: string
  email: string
  role: string
  firstName: string
  lastName: string
  doctorId?: string
  permissions?: string
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser
      token?: string
    }
  }
}

/** A full access token: has a role and is not an intermediate (e.g. 2FA) step token. */
export function isAccessToken(payload: unknown): boolean {
  const p = payload as { id?: unknown; role?: unknown; step?: unknown } | null
  return Boolean(p && typeof p.id === 'string' && typeof p.role === 'string' && p.role && p.step === undefined)
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null

  if (!token) {
    res.status(401).json({ error: 'Authentication required' })
    return
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET!) as AuthUser

    // Only completed sign-ins are accepted. The short-lived 2FA token
    // ({ id, step: '2fa' }) is signed with the same secret but proves only the
    // password; it is valid solely at /auth/2fa (which verifies it directly).
    if (!isAccessToken(payload)) {
      res.status(401).json({ error: 'Invalid or expired token' })
      return
    }

    // Reject blacklisted tokens (e.g. post-logout)
    if (await isTokenBlacklisted(token)) {
      res.status(401).json({ error: 'Token has been revoked. Please log in again.' })
      return
    }

    req.user  = payload
    req.token = token
    next()
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' })
  }
}

export function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null
  if (token) {
    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET!) as AuthUser
      if (isAccessToken(payload)) { req.user = payload; req.token = token }
    } catch { /* ignore */ }
  }
  next()
}
