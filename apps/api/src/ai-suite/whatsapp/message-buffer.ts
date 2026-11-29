import { processInbound } from './whatsapp.service'
import { prisma } from '../../lib/prisma'

// Per-conversation message buffer that debounces rapid-fire WhatsApp texts
// into a single processInbound call. Prevents concurrent agent replies when
// a patient sends several messages in quick succession.
//
// Wamid dedup uses a two-layer strategy:
//   1. In-memory Map  — fast, synchronous, zero DB overhead (catches same-process duplicates)
//   2. DB table       — persists across PM2 restarts (catches post-restart dual-webhook duplicates)
// The same wamid can arrive via both the Africa's Talking webhook AND the WhatsApp
// Cloud API webhook. If PM2 restarts between the two deliveries the memory layer is
// cleared; the DB layer catches it regardless.

const DEBOUNCE_MS  = 1500
const MAX_WAIT_MS  = 8000
const WAMID_TTL_MS = 6 * 60 * 60 * 1000   // 6 hours — covers AT → restart → Cloud API re-delivery gap

// ── Layer 1: in-memory fast path ──────────────────────────────────────────────
const seenWamids = new Map<string, number>()  // wamid → expiry timestamp

function isWamidSeenMemory(wamid: string): boolean {
  if (!wamid) return false
  const exp = seenWamids.get(wamid)
  if (exp === undefined) return false
  if (Date.now() > exp) { seenWamids.delete(wamid); return false }
  return true
}

function markWamidSeenMemory(wamid: string): void {
  if (!wamid) return
  seenWamids.set(wamid, Date.now() + WAMID_TTL_MS)
  if (seenWamids.size > 500) {
    const now = Date.now()
    for (const [k, exp] of seenWamids) { if (now > exp) seenWamids.delete(k) }
  }
}

// ── Layer 2: DB persistence (restart-safe) ────────────────────────────────────
let _cleanupCounter = 0

async function isWamidSeenDb(wamid: string): Promise<boolean> {
  if (!wamid) return false
  try {
    const row = await prisma.processedWamid.findFirst({
      where: { wamid, processedAt: { gte: new Date(Date.now() - WAMID_TTL_MS) } },
    })
    return row !== null
  } catch (err) {
    console.error('[MessageBuffer] isWamidSeenDb error:', err instanceof Error ? err.message : String(err))
    return false  // DB failure must never block message processing
  }
}

async function markWamidSeenDb(wamid: string): Promise<void> {
  if (!wamid) return
  try {
    await prisma.processedWamid.upsert({ where: { wamid }, create: { wamid }, update: {} })
    // Periodic cleanup so the table stays tiny
    if (++_cleanupCounter % 50 === 0) {
      prisma.processedWamid
        .deleteMany({ where: { OR: [
          { wamid: { not: { startsWith: 'outbound:' } }, processedAt: { lt: new Date(Date.now() - WAMID_TTL_MS) } },
          { wamid: { startsWith: 'outbound:' }, processedAt: { lt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) } },
        ] } })
        .catch(() => {})
    }
  } catch {
    // Non-fatal — in-memory layer still protects within this process lifetime
  }
}

// ── Message buffer ─────────────────────────────────────────────────────────────
interface BufferEntry {
  messages:       Array<{ text: string; wamid: string; metadata?: string }>
  phoneNumberId?: string
  debounceTimer:  ReturnType<typeof setTimeout>
  maxTimer:       ReturnType<typeof setTimeout>
}

const buffer = new Map<string, BufferEntry>()

function flush(from: string): void {
  const entry = buffer.get(from)
  if (!entry) return

  clearTimeout(entry.debounceTimer)
  clearTimeout(entry.maxTimer)
  buffer.delete(from)

  if (!entry.messages.length) return

  const combined  = entry.messages.map(m => m.text).join('\n')
  const lastWamid = entry.messages[entry.messages.length - 1].wamid

  if (entry.messages.length > 1) {
    console.log(
      `[MessageBuffer] Batching ${entry.messages.length} inbound messages (contents redacted)`
    )
  }

  // Do not collapse multiple recordings into a single message: each audio attachment
  // needs its own message row and metadata for playback. Plain text keeps debounce batching.
  if (entry.messages.some(m => m.metadata)) {
    for (const m of entry.messages) {
      processInbound(from, m.text, m.wamid, entry.phoneNumberId, m.metadata).catch((err: unknown) => {
        console.error('[MessageBuffer] voice-note processing failed:', err instanceof Error ? err.message : String(err))
      })
    }
    return
  }
  processInbound(from, combined, lastWamid, entry.phoneNumberId).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[MessageBuffer] processInbound error for ${from}:`, msg)
  })
}

function _doBuffer(from: string, text: string, wamid: string, phoneNumberId?: string, metadata?: string): void {
  const existing = buffer.get(from)
  if (existing) {
    clearTimeout(existing.debounceTimer)
    existing.messages.push({ text, wamid, metadata })
    existing.debounceTimer = setTimeout(() => flush(from), DEBOUNCE_MS)
  } else {
    const debounceTimer = setTimeout(() => flush(from), DEBOUNCE_MS)
    const maxTimer      = setTimeout(() => flush(from), MAX_WAIT_MS)
    buffer.set(from, { messages: [{ text, wamid, metadata }], phoneNumberId, debounceTimer, maxTimer })
  }
}

async function _checkDbThenBuffer(from: string, text: string, wamid: string, phoneNumberId?: string, metadata?: string): Promise<void> {
  if (await isWamidSeenDb(wamid)) {
    console.log(`[MessageBuffer] Duplicate wamid ...${wamid.slice(-16)} from ${from} — skipping (dedup:db, post-restart)`)
    return
  }
  void markWamidSeenDb(wamid)
  _doBuffer(from, text, wamid, phoneNumberId, metadata)
}

export function enqueueMessage(from: string, text: string, wamid: string, phoneNumberId?: string, metadata?: string): void {
  // Layer 1 — sync memory check (covers same-process dual-webhook arrivals)
  if (isWamidSeenMemory(wamid)) {
    console.log(`[MessageBuffer] Duplicate wamid ...${wamid.slice(-16)} from ${from} — skipping (dedup:memory)`)
    return
  }
  // Mark memory immediately (JS is single-threaded — no race between two sync checks)
  markWamidSeenMemory(wamid)

  // Layer 2 — async DB check (covers post-restart arrivals); caller signature stays void
  void _checkDbThenBuffer(from, text, wamid, phoneNumberId, metadata)
}
