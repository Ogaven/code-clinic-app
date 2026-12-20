import { prisma } from '../../lib/prisma'
import { ENQUIRY_CHANNELS, EnquiryDates } from '../../crm-automation/enquiry-overview.service'

const COMMENT_CHANNELS = new Set(['FACEBOOK_COMMENT', 'INSTAGRAM_COMMENT'])
type Message = { role: string; content: string; status: string | null; createdAt: Date }
type Thread = { channel: string; agentEnabled: boolean; messages: Message[] }

export function isAcknowledgement(content: string) {
  const clean = content.trim().toLowerCase().replace(/[\p{P}\p{S}\s\uFE0F]/gu, '')
  return /^(?:thanks|thankyou|thankyouverymuch|thanksalot|ok|okay|noted|alright|great|perfect|sure|yourewelcome)$/.test(clean)
    || /^reacted with\s/i.test(content.trim())
    || (!clean && /[👍🙏❤️😊👌]/u.test(content) && !/[?]/.test(content))
}

export function summarizeThread(thread: Thread) {
  const messages = thread.messages.filter(m => m.role === 'USER' || m.role === 'AGENT')
  const incoming = messages.filter(m => m.role === 'USER')
  const outgoing = messages.filter(m => m.role === 'AGENT')
  // Null is a recorded response without delivery evidence on some channels.
  // Failed/pending replies never satisfy the response metric.
  const replies = outgoing.filter(m => m.status === null || ['sent', 'delivered', 'read'].includes(m.status))
  const substantive = incoming.filter(m => !isAcknowledgement(m.content))
  const first = substantive[0]
  const latest = substantive[substantive.length - 1]
  const firstReply = first && replies.find(m => m.createdAt >= first.createdAt)
  const lastInbound = incoming[incoming.length - 1]
  return {
    incoming: incoming.length, outgoing: outgoing.length,
    failed: outgoing.filter(m => m.status === 'failed').length,
    replied: Boolean(firstReply),
    needsReply: Boolean(latest && lastInbound === latest && !replies.some(m => m.createdAt >= latest.createdAt)),
    responseMs: firstReply && first ? firstReply.createdAt.getTime() - first.createdAt.getTime() : null,
    isComment: COMMENT_CHANNELS.has(thread.channel),
  }
}

export async function receptionPerformance(dates?: EnquiryDates, doctorId?: string) {
  const scope = { channel: { in: ENQUIRY_CHANNELS }, ...(doctorId ? { patient: { appointments: { some: { doctorId } } } } : {}) }
  const messageWhere = { role: { in: ['USER', 'AGENT'] }, ...(dates ? { createdAt: dates } : {}) }
  const channels = Object.fromEntries(ENQUIRY_CHANNELS.map(ch => [ch, { incomingThreads: 0, outgoingOnly: 0, incomingMessages: 0, outgoingMessages: 0, failedMessages: 0, inboxChats: 0, trackedPosts: 0 }]))
  const result = { channels, incomingConversations: 0, outboundOnly: 0, receivedComments: 0, commentThreads: 0, aiAssigned: 0, staffAssigned: 0, recordedReplies: 0, mayNeedReply: 0, failedMessages: 0, responseSample: 0, averageResponseSeconds: null as number | null }
  const [inboxGroups, commentMessages] = await Promise.all([
    prisma.aiConversation.groupBy({ by: ['channel'], where: { ...scope, archivedAt: null, NOT: { channel: 'WEBSITE', messages: { none: { role: 'USER' } } } }, _count: { _all: true } }),
    prisma.aiMessage.findMany({ where: { role: { in: ['USER','AGENT'] }, metadata: { not: null }, conversation: { ...scope, channel: { in: [...COMMENT_CHANNELS] } } }, select: { metadata: true, conversation: { select: { channel: true } } } }),
  ])
  for (const group of inboxGroups) channels[group.channel].inboxChats = group._count._all
  const posts: Record<string, Set<string>> = { FACEBOOK_COMMENT: new Set(), INSTAGRAM_COMMENT: new Set() }
  for (const message of commentMessages) {
    try {
      const meta = JSON.parse(message.metadata || '{}')
      if (meta?.postId) posts[message.conversation.channel]?.add(String(meta.postId))
    } catch { /* malformed historical metadata is not evidence of a post */ }
  }
  for (const [channel, ids] of Object.entries(posts)) channels[channel].trackedPosts = ids.size
  let cursor: string | undefined
  let responseMs = 0
  // Page by immutable ID; return aggregates only, not message or patient data.
  for (;;) {
    const rows = await prisma.aiConversation.findMany({
      where: { ...scope, messages: { some: messageWhere }, NOT: { channel: 'WEBSITE', messages: { none: { role: 'USER' } } } },
      orderBy: { id: 'asc' }, take: 100, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, channel: true, agentEnabled: true, messages: { where: messageWhere, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { role: true, content: true, status: true, createdAt: true } } },
    })
    for (const row of rows) {
      const s = summarizeThread(row)
      const ch = channels[row.channel]
      ch.incomingMessages += s.incoming
      ch.outgoingMessages += s.outgoing
      ch.failedMessages += s.failed
      result.failedMessages += s.failed
      if (s.incoming) ch.incomingThreads++
      else if (s.outgoing) ch.outgoingOnly++
      if (s.isComment) {
        result.receivedComments += s.incoming
        if (s.incoming) result.commentThreads++
        continue
      }
      if (!s.incoming) { if (s.outgoing) result.outboundOnly++; continue }
      result.incomingConversations++
      if (row.agentEnabled) result.aiAssigned++; else result.staffAssigned++
      if (s.replied) result.recordedReplies++
      if (s.needsReply) result.mayNeedReply++
      if (s.responseMs !== null) { responseMs += s.responseMs; result.responseSample++ }
    }
    if (rows.length < 100) break
    cursor = rows[rows.length - 1].id
  }
  if (result.responseSample) result.averageResponseSeconds = Math.round(responseMs / result.responseSample / 1000)
  return result
}
