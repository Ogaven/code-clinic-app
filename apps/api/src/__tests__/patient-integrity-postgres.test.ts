import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import bcrypt from 'bcryptjs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
vi.mock('../services/gcal', () => ({ syncAppointmentToGCal: vi.fn(async () => {}) }))
vi.mock('../ai-suite/notifications/notification.service', () => ({ sendAppointmentNotification: vi.fn(async () => {}) }))
vi.mock('../ai-suite/whatsapp/whatsapp.service', () => ({ sendWhatsAppMessage: vi.fn(async () => {}), sendWhatsAppTemplate: vi.fn(async () => {}) }))
vi.mock('../services/push.service', () => ({ sendPushToUser: vi.fn(async () => {}) }))
vi.mock('../crm-automation/waitlist.service', () => ({ notifyWaitlistForOpenSlot: vi.fn(async () => ({})), notifyReceptionIfWaitlistUnfilled: vi.fn(async () => {}) }))
vi.mock('../crm-automation/review-request.service', () => ({ scheduleReviewRequest: vi.fn(async () => {}) }))
vi.mock('../crm-automation/lead-patient-link.service', () => ({ checkAndConvertLeadOnBooking: vi.fn(async () => {}) }))
vi.mock('../crm-automation/automation-events.service', () => ({ exitActiveEnrollments: vi.fn(async () => {}) }))
vi.mock('../ai-suite/agent/agent.service', () => ({ getAgentReplyV2OpenAI: vi.fn(async () => 'Public reply') }))
vi.mock('../services/agent/unified-agent', () => ({ runAgent: vi.fn(async () => ({ text: 'Public reply' })) }))
import { processInboundSMS } from '../ai-suite/sms/sms.service'
import { runAgent } from '../services/agent/unified-agent'
import { getAgentReplyV2OpenAI } from '../ai-suite/agent/agent.service'
import { authorizeVoiceCallMetadata } from '../ai-suite/voice/voice-identity-token'
import voiceLlm from '../ai-suite/voice/voice-llm.routes'
import { recordMissedCall } from '../crm-automation/missed-call.service'
import { prisma } from '../lib/prisma'
import patients from '../routes/patients'
import auth from '../routes/auth'
import scheduling from '../routes/scheduling'
import { createAppointment } from '../ai-suite/booking/booking.service'
import { normalizePhone } from '../utils/phone'
const integrationUrl = process.env.CRM_INTEGRATION_DATABASE_URL
if (integrationUrl) {
 const parsed = new URL(integrationUrl)
 if (!['localhost','127.0.0.1'].includes(parsed.hostname) || !['/patient_incident','/codeclinic_ci_integration'].includes(parsed.pathname)) throw new Error('Disposable fixture database only')
}
vi.mock('../lib/prisma', async () => {
 const { PrismaClient } = await import('@prisma/client')
 const url = process.env.CRM_INTEGRATION_DATABASE_URL
 return { prisma: new PrismaClient(url ? { datasources: { db: { url } } } : undefined) }
})
describe.skipIf(!integrationUrl)('patient integrity database regression', () => {
let server: Server, base: string, receptionist: string, doctorId: string, serviceId: string
let token: string
const demographics = {
  firstName: 'Synthetic', lastName:'Fixture', phone:'0700000011', email:'fixture@example.invalid',
  gender:'MALE', dob:'1994-05-07', address:'Synthetic street', district:'Synthetic district',
  nextOfKinName:'Synthetic guardian', nextOfKinPhone:'0700000012', nextOfKinRelation:'Sibling',
  referralSource:'Website', allergies:'Synthetic allergy', medicalHistory:'Synthetic history',
}
const fields = Object.keys(demographics)
const snapshot = async (id:string) => {
 const row = await prisma.patient.findUniqueOrThrow({where:{id}})
 return Object.fromEntries(fields.map(key=>[key,key==='dob'?row.dob?.toISOString().slice(0,10) ?? null:(row as any)[key]]))
}
function delta(a:Record<string,unknown>,b:Record<string,unknown>) { return fields.filter(k=>a[k]!==b[k]) }
function report(step:string,status:number,changed:string[]) { console.log(JSON.stringify({step,status,changed})) }
async function call(path:string,method='GET',body?:object,usingToken=token) {
 const response=await fetch(base+path,{method,headers:{'Content-Type':'application/json',...(usingToken?{Authorization:'Bearer '+usingToken}:{})},body:body?JSON.stringify(body):undefined})
 const result:any=await response.json()
 return {status:response.status,result}
}
async function login() {
 const res=await call('/auth/login','POST',{email:'patient-integrity-staff@example.invalid',password:'synthetic-password'},'')
 expect(res.status).toBe(200)
 token=res.result.accessToken
 expect(token).toBeTruthy()
}
beforeAll(async()=>{
 const user=await prisma.user.create({data:{email:'patient-integrity-staff@example.invalid',passwordHash:await bcrypt.hash('synthetic-password',4),role:'RECEPTIONIST',firstName:'Synthetic',lastName:'Receptionist'}})
 receptionist=user.id
 const doctorUser=await prisma.user.create({data:{email:'patient-integrity-dentist@example.invalid',passwordHash:'unused',role:'DOCTOR',firstName:'Synthetic',lastName:'Dentist'}})
 doctorId=(await prisma.doctor.create({data:{userId:doctorUser.id}})).id
 serviceId=(await prisma.service.create({data:{name:'Synthetic consultation',category:'Synthetic',priceUGX:0}})).id
 const app=express()
 app.use(express.json())
 app.use('/auth',auth)
 app.use('/voice',voiceLlm)
 app.use('/patients',patients)
 app.use('/scheduling',scheduling)
 await new Promise<void>(resolve=>{server=app.listen(0,'127.0.0.1',resolve)})
 base='http://127.0.0.1:'+(server.address() as AddressInfo).port
 await login()
})
afterAll(async()=>{
 if(server) await new Promise<void>(resolve=>server.close(()=>resolve()))
 await prisma.$disconnect()
})
it('isolates shared and inactive contacts from existing linked history and retains staff booking', async () => {
 const phone = '+256700009931'
 const a = await prisma.patient.create({ data: { firstName: 'Synthetic One', lastName: 'Family', phone } })
 const b = await prisma.patient.create({ data: { firstName: 'Synthetic Two', lastName: 'Family', phone, isActive: false } })
 const old = await Promise.all(['SMS', 'VOICE'].map(channel => prisma.aiConversation.create({
   data: { channel, phoneNumber: phone, patientId: a.id, messages: { create: { role: 'AGENT', content: 'Synthetic private history' } } },
 })))
 await processInboundSMS(phone, 'STOP')
 await processInboundSMS(phone, 'START')
 const voiceRequest = { custom_llm_extra_body: authorizeVoiceCallMetadata({ caller_phone: phone, call_id: 'synthetic-call' }), messages: [{ role: 'user', content: 'My appointments?' }] }
 const forgedVoice = await call('/voice/llm', 'POST', { ...voiceRequest, custom_llm_extra_body: { ...voiceRequest.custom_llm_extra_body, caller_phone: '+256700009999' } })
 expect(forgedVoice.status).toBe(403)
 const voice = await call('/voice/llm', 'POST', voiceRequest)
 expect(voice.result.choices[0].message.content).toContain('verify')
 expect(runAgent).not.toHaveBeenCalled()
 expect(getAgentReplyV2OpenAI).not.toHaveBeenCalled()
 expect(await prisma.consentLog.count({ where: { channel: 'SMS', status: 'OPT_OUT', patientId: { in: [a.id, b.id] } } })).toBe(2)
 expect(await prisma.consentLog.count({ where: { channel: 'SMS', status: 'OPT_IN', patientId: { in: [a.id, b.id] } } })).toBe(0)
 expect(await prisma.aiMessage.count({ where: { conversationId: { in: old.map(row => row.id) } } })).toBe(2)
 expect(await prisma.aiConversation.count({ where: { phoneNumber: phone, patientId: null, status: 'HUMAN_TAKEOVER', agentEnabled: false } })).toBe(2)
 const missed = await recordMissedCall({ provider: 'MOCK', fromNumber: phone, toNumber: '+256700009999' })
 expect(missed).toMatchObject({ patientId: null, textBackStatus: 'SKIPPED_IDENTITY_REVIEW' })
 const booked = await call('/scheduling/appointments', 'POST', { patientId: a.id, doctorId, serviceId, startAt: '2099-03-01T06:00:00.000Z', notify: false })
 expect(booked.status).toBe(201)
 expect(booked.result.patientId).toBe(a.id)
 const inactivePhone = '+256700009932'
 await prisma.patient.create({ data: { firstName: 'Synthetic Inactive', lastName: 'Fixture', phone: inactivePhone, isActive: false } })
 await processInboundSMS(inactivePhone, 'Hello')
 expect(await prisma.aiConversation.findFirst({ where: { phoneNumber: inactivePhone } })).toMatchObject({ patientId: null, status: 'HUMAN_TAKEOVER' })
})
it('preserves patient data, rejects invalid/stale edits and blocks destructive actions',async()=>{
 const created=await call('/patients','POST',{firstName:'Synthetic',lastName:'Fixture',phone:demographics.phone,patientType:'EXISTING',consentBotComms:false})
 expect(created.status).toBe(201)
 const id=created.result.id
 const readVersion=async()=> (await prisma.patient.findUniqueOrThrow({where:{id}})).updatedAt.toISOString()
 const patch=async (data:object)=>call('/patients/'+id,'PATCH',{...data,expectedUpdatedAt:await readVersion()})
 const write=await patch(demographics)
 expect(write.status).toBe(200)
 const populated=await snapshot(id)
 expect(populated).toEqual({...demographics,phone:normalizePhone(demographics.phone)})
 expect((await call('/patients/'+id)).result.email).toBe(demographics.email)
 await call('/auth/logout','POST')
 await new Promise(resolve=>setTimeout(resolve,1100))
 await login()
 expect(await snapshot(id)).toEqual(populated)
 const booked=await call('/scheduling/appointments','POST',{patientId:id,doctorId,serviceId,startAt:'2099-01-01T06:00:00.000Z',notify:false})
 expect(booked.status).toBe(201)
 expect((await call('/scheduling/appointments/'+booked.result.id+'/status','PATCH',{status:'ARRIVED'})).status).toBe(200)
 expect(await snapshot(id)).toEqual(populated)
 expect((await call('/patients/'+id,'PATCH',{status:'ACTIVE'})).status).toBe(200)
 expect(await snapshot(id)).toEqual(populated)
 expect((await call('/patients/'+id,'PATCH',{isActive:false})).status).toBe(200)
 expect((await prisma.patient.findUniqueOrThrow({where:{id}})).isActive).toBe(false)
 expect((await call('/patients/'+id,'PATCH',{isActive:true})).status).toBe(200)
 expect(await snapshot(id)).toEqual(populated)
 expect((await patch({email:'bad-email'})).status).toBe(400)
 expect((await patch({dob:'2026-02-31'})).status).toBe(400)
 expect((await patch({notes:'unsupported'})).status).toBe(400)
 const emptyFields=['email','address','district','nextOfKinName','nextOfKinPhone','nextOfKinRelation','allergies','medicalHistory','referralSource']
 expect((await patch(Object.fromEntries(emptyFields.map(k=>[k,''])))).status).toBe(400)
 expect(await snapshot(id)).toEqual(populated)
 const stale=await readVersion()
 await new Promise(resolve=>setTimeout(resolve,25))
 expect((await patch({email:'updated@example.invalid'})).status).toBe(200)
 expect((await call('/patients/'+id,'PATCH',{address:'stale value',expectedUpdatedAt:stale})).status).toBe(409)
 expect((await snapshot(id)).address).toBe(demographics.address)
 expect((await patch({email:'',confirmedClearFields:['email']})).status).toBe(200)
 expect((await snapshot(id)).email).toBeNull()
 expect((await call('/patients','POST',{firstName:'Synthetic',lastName:'Fixture',phone:demographics.phone,consentBotComms:false})).status).toBe(409)
 // A shared family contact can be registered under a distinct identity.
 const family=await call('/patients','POST',{firstName:'Different',lastName:'Fixture',phone:demographics.phone,consentBotComms:false})
 expect(family.status).toBe(201)
 await expect(createAppointment(null,doctorId,serviceId,new Date('2099-04-01T06:00:00Z'),demographics.phone,'Synthetic')).rejects.toThrow('identity')
 expect((await call('/patients/'+id,'DELETE')).status).toBe(409)
 expect((await call('/patients/bulk-delete','POST',{patientIds:[id]})).status).toBe(409)
 expect(await prisma.appointment.findUnique({where:{id:booked.result.id}})).not.toBeNull()
 // A verified administrator merge preserves the booked appointment and
 // consent record; the source patient is archived and cannot be reactivated.
 const admin=await prisma.user.create({data:{email:'patient-integrity-admin@example.invalid',passwordHash:await bcrypt.hash('synthetic-password',4),role:'ADMIN',firstName:'Synthetic',lastName:'Admin'}})
 const adminLogin=await call('/auth/login','POST',{email:admin.email,password:'synthetic-password'},'')
 expect(adminLogin.status).toBe(200)
 token=adminLogin.result.accessToken
 const target=await prisma.patient.create({data:{firstName:demographics.firstName,lastName:demographics.lastName,phone:normalizePhone(demographics.phone),dob:new Date(demographics.dob)}})
 const source=await prisma.patient.findUniqueOrThrow({where:{id}})
 const merged=await call('/patients/'+target.id+'/merge','POST',{sourceId:id,confirmedSamePatient:true,sourceUpdatedAt:source.updatedAt.toISOString(),targetUpdatedAt:target.updatedAt.toISOString()})
 expect(merged.status).toBe(200)
 expect((await prisma.patient.findUniqueOrThrow({where:{id}})).isActive).toBe(false)
 expect((await prisma.appointment.findUniqueOrThrow({where:{id:booked.result.id}})).patientId).toBe(target.id)
 expect(await prisma.patientConsent.count({where:{patientId:target.id}})).toBe(1)
 expect((await prisma.patient.findUniqueOrThrow({where:{id:target.id}})).address).toBe(demographics.address)
 expect((await call('/patients/'+id,'PATCH',{isActive:true})).status).toBe(409)
 const audit=await prisma.auditLog.findMany({where:{resourceId:id,resource:'PATIENT',action:'UPDATE'}})
 expect(audit.some(row=>row.metadata?.includes('changedFields'))).toBe(true)
 expect(audit.some(row=>row.metadata?.includes('updated@example.invalid'))).toBe(false)
})
})
