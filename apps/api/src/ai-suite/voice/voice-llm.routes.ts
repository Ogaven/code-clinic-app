import { verifyVoiceCallMetadata } from './voice-identity-token'
// ── voice-llm.routes.ts ───────────────────────────────────────────────────────
// OpenAI-compatible chat completions endpoint consumed by ElevenLabs ConvAI
// as the custom LLM for voice calls.
//
// ElevenLabs sends:
//   POST /ai-suite/voice/llm
//   {
//     "model": "...",
//     "messages": [
//       { "role": "system", "content": "..." },
//       { "role": "user",   "content": "caller's transcribed speech" }
//     ],
//     "stream": false,
//     "custom_llm_extra_body": { "caller_phone": "256...", "call_id": "..." }
//   }
//
// We run our unified OpenAI agent (with all 16 tools) and return an
// OpenAI-format response.

import { Router }    from 'express'
import { prisma }    from '../../lib/prisma'
import { runAgent }  from '../../services/agent/unified-agent'
import { normalizePhone } from '../../utils/phone'
import { recordVerifiedConversationInbound } from '../../crm-automation/verified-conversation-intake'
import { contactConversation, notifyContactIdentityReview, resolveContactIdentity } from '../../services/contact-identity.service'

const router = Router()

// ── POST /ai-suite/voice/llm ─────────────────────────────────────────────────

router.post('/llm', async (req, res) => {
  try {
    const body = req.body as {
      model?:                string
      messages?:             Array<{ role: string; content: string }>
      stream?:               boolean
      custom_llm_extra_body?: Record<string, string>
    }

    if (!verifyVoiceCallMetadata(body.custom_llm_extra_body)) {
      return res.status(403).json({ error: 'Unverified voice session' })
    }

    // ── Extract per-session metadata injected by sip.service / voice-channel ──
    const callerPhone  = normalizePhone(body.custom_llm_extra_body?.caller_phone ?? 'unknown')
    const callId       = body.custom_llm_extra_body?.call_id       ?? `voice-${Date.now()}`
    const agentMode    = body.custom_llm_extra_body?.agent_mode    ?? 'INBOUND'
    const queueItemId  = body.custom_llm_extra_body?.queue_item_id ?? undefined

    // ── Get the last user message (caller's speech) ─────────────────────────
    const messages  = body.messages ?? []
    const userMsg   = [...messages].reverse().find(m => m.role === 'user')
    const userText  = userMsg?.content?.trim() ?? ''

    if (!userText) {
      return res.json(openAiResponse('How can I help you today?', callId))
    }

    const identity = await resolveContactIdentity(callerPhone)
    const conversation = await contactConversation(identity, 'VOICE')
    if (identity.requiresReview || !conversation.agentEnabled || conversation.status === 'HUMAN_TAKEOVER') {
      await prisma.aiMessage.create({ data: { conversationId: conversation.id, role: 'USER', content: userText } })
      if (agentMode === 'INBOUND') await recordVerifiedConversationInbound(conversation.id,userText)
      await notifyContactIdentityReview(conversation.id)
      return res.json(openAiResponse('A member of our team can help verify your details. Please contact reception on 0205477000.', callId))
    }

    // ── Run OpenAI agent ─────────────────────────────────────────────────────
    const agentResponse = await runAgent({
      phoneNumber:      callerPhone,
      channel:          'VOICE',
      direction:        agentMode === 'INBOUND' ? 'INBOUND' : 'OUTBOUND',
      incomingMessage:  userText,
      outboundQueueId:  queueItemId,
    })

    const replyText = agentResponse?.text ?? 'I\'m sorry, I didn\'t catch that. Could you repeat?'

    // ── Save to conversation log ────────────────────────────────────────────
    if (conversation) {
      await prisma.aiMessage.createMany({
        data: [
          { conversationId: conversation.id, role: 'USER',  content: userText },
          { conversationId: conversation.id, role: 'AGENT', content: replyText },
        ],
      }).catch(() => null)
      if (agentMode === 'INBOUND') await recordVerifiedConversationInbound(conversation.id,userText)
    }

    return res.json(openAiResponse(replyText, callId))
  } catch (err: any) {
    console.error('[VoiceLLM] Error:', err.message)
    // Return a graceful fallback — ElevenLabs will speak this to the caller
    return res.json(openAiResponse(
      'I\'m sorry, I\'m having a technical issue. Please hold or call us back at 0205477000.',
      'error',
    ))
  }
})

// ── Helper: format OpenAI-compatible response ─────────────────────────────────

function openAiResponse(content: string, id: string) {
  return {
    id:      `chatcmpl-${id}`,
    object:  'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model:   'gpt-5.6-sol',
    choices: [{
      index:         0,
      message:       { role: 'assistant', content },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

export default router
