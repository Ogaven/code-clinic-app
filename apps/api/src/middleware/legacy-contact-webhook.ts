import { createHash, timingSafeEqual } from 'node:crypto'
import type { RequestHandler } from 'express'

const digest = (value: string) => createHash('sha256').update(value).digest()

// The legacy callbacks are dormant. Only enable them when their caller can
// authenticate, because an asserted From number can affect patient history.
export const requireLegacyContactWebhook: RequestHandler = (req, res, next) => {
  const secret = process.env.AT_CONTACT_WEBHOOK_SECRET
  if (!secret || secret.length < 32) {
    res.sendStatus(404)
    return
  }
  const authorization = req.get('authorization') ?? ''
  if (!authorization.startsWith('Bearer ') || !timingSafeEqual(digest(authorization.slice(7)), digest(secret))) {
    res.sendStatus(403)
    return
  }
  next()
}
