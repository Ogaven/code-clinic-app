import { createHmac, timingSafeEqual } from 'node:crypto'

const MAX_CALL_DURATION_MS = 45 * 60_000

function callSignature(meta: Record<string, string>, expiresAt: string, secret: string) {
  return createHmac('sha256', secret).update(JSON.stringify([
    'voice-patient-identity-v1', expiresAt, meta.call_id, meta.caller_phone,
    meta.agent_mode ?? 'INBOUND', meta.queue_item_id ?? '',
  ])).digest()
}

export function authorizeVoiceCallMetadata(meta: Record<string, string>): Record<string, string> {
  const secret = process.env.JWT_SECRET
  if (!secret) throw new Error('Voice identity signing requires JWT_SECRET')
  const expiresAt = String(Date.now() + MAX_CALL_DURATION_MS)
  return { ...meta, identity_expires_at: expiresAt, identity_proof: callSignature(meta, expiresAt, secret).toString('hex') }
}

export function verifyVoiceCallMetadata(meta?: Record<string, string>): boolean {
  const secret = process.env.JWT_SECRET
  if (!secret || !meta || !meta.call_id || !meta.caller_phone || !/^[a-f0-9]{64}$/.test(meta.identity_proof ?? '')) return false
  const expiresAt = Number(meta.identity_expires_at)
  const now = Date.now()
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + MAX_CALL_DURATION_MS) return false
  return timingSafeEqual(Buffer.from(meta.identity_proof, 'hex'), callSignature(meta, meta.identity_expires_at, secret))
}
