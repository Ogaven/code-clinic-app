import { describe, expect, it } from 'vitest'
import { summarizeThread, isAcknowledgement } from './reception-performance'
const m = (role: string, content: string, second: number, status: string | null = null) => ({ role, content, status, createdAt: new Date(second*1000) })
const thread = (...messages: ReturnType<typeof m>[]) => ({ channel:'WHATSAPP', agentEnabled:true, messages })
describe('AI receptionist metrics', () => {
  it('does not convert reminders and audit entries to incoming enquiries', () => {
    expect(summarizeThread(thread(m('AGENT','appointment reminder',1,'sent'),m('SYSTEM','taken over',2)))).toMatchObject({incoming:0,outgoing:1,replied:false,needsReply:false,responseMs:null})
  })
  it('counts only a recorded reply after a substantive enquiry', () => {
    expect(summarizeThread(thread(m('AGENT','reminder',1),m('USER','Can I book?',10),m('AGENT','failed',20,'failed'),m('AGENT','Yes',40,'sent')))).toMatchObject({incoming:1,replied:true,needsReply:false,responseMs:30000,failed:1})
  })
  it('does not treat a failed reply as successful or a thank-you as waiting', () => {
    expect(summarizeThread(thread(m('USER','Where are you?',1),m('AGENT','reply',2,'failed')))).toMatchObject({replied:false,needsReply:true,responseMs:null})
    expect(summarizeThread(thread(m('USER','Thanks 😊',1)))).toMatchObject({incoming:1,needsReply:false,replied:false})
    expect(isAcknowledgement('Reacted with 👍')).toBe(true)
    expect(isAcknowledgement('Thanks, can I book?')).toBe(false)
  })
  it('keeps public comments separate', () => {
    expect(summarizeThread({...thread(m('USER','Question',1)),channel:'INSTAGRAM_COMMENT'})).toMatchObject({isComment:true,incoming:1})
  })
})
