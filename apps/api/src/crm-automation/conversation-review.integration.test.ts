import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import type { PrismaClient } from '@prisma/client'

const config = vi.hoisted(() => {
  const url=process.env.CRM_INTEGRATION_DATABASE_URL
  const enabled=!!url && url!==process.env.DATABASE_URL && /(^|[_-])(test|testing|ci)([_-]|$)/i.test(new URL(url).pathname.slice(1))
  return {url,enabled,userId:'',client:null as any}
})
vi.mock('../lib/prisma',async()=>{
  if (!config.enabled) return {prisma:{}}
  const {PrismaClient}=await import('@prisma/client')
  config.client=new PrismaClient({datasources:{db:{url:config.url!}}})
  return {prisma:config.client}
})
vi.mock('../middleware/auth',()=>({requireAuth:(req:any,_res:any,next:any)=>{req.user={id:config.userId,role:'ADMIN'};next()}}))
vi.mock('../middleware/rbac',()=>({adminAndReceptionist:(_req:any,_res:any,next:any)=>next()}))
vi.mock('./lead-intake.service',()=>({handleNewLeadCreated:vi.fn().mockResolvedValue({})}))
import router from './conversation-review.routes'

const suite=config.enabled?describe:describe.skip
suite('conversation review — isolated PostgreSQL',()=>{
  let db:PrismaClient,server:Server,origin:string
  const conversationIds:string[]=[]
  const testPhones:string[]=[]
  beforeAll(async()=>{
    db=config.client
    const user=await db.user.create({data:{email:'review-'+randomUUID()+'@example.invalid',passwordHash:'synthetic',firstName:'Test',lastName:'Reviewer',role:'ADMIN'}})
    config.userId=user.id
    const app=express();app.use(express.json(),router)
    await new Promise<void>(resolve=>{server=app.listen(0,'127.0.0.1',resolve)})
    origin='http://127.0.0.1:'+(server.address() as any).port
  })
  afterAll(async()=>{
    if(server) await new Promise<void>(resolve=>server.close(()=>resolve()))
    if(!db)return
    await db.auditLog.deleteMany({where:{userId:config.userId}})
    await db.lead.deleteMany({where:{externalSubmissionId:{in:testPhones.map(p=>'contact:'+p)}}})
    await db.aiConversation.deleteMany({where:{id:{in:conversationIds}}})
    await db.user.deleteMany({where:{id:config.userId}})
    await db.$disconnect()
  })
  async function make(content:string){
    const phone='test-session-'+randomUUID();testPhones.push(phone)
    const c=await db.aiConversation.create({data:{channel:'WEBSITE',phoneNumber:phone,messages:{create:{role:'USER',content}}},include:{messages:true}})
    conversationIds.push(c.id);return c
  }
  function classify(id:string,messageId:string,category:string){
    return fetch(origin+'/enquiries/conversations/'+id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({category,messageId,confirmed:true})})
  }
  it('keeps a job enquiry out of acquisition, with review audit evidence',async()=>{
    const c=await make('Are there job vacancies?')
    expect((await classify(c.id,c.messages[0].id,'SPAM_JOBS')).status).toBe(200)
    expect(await db.lead.count({where:{externalSubmissionId:'contact:'+c.phoneNumber}})).toBe(0)
    expect((await db.aiConversation.findUniqueOrThrow({where:{id:c.id}})).enquiryCategory).toBe('SPAM_JOBS')
    expect(await db.auditLog.count({where:{resourceId:c.id,userId:config.userId}})).toBe(1)
  })
  it('creates exactly one verified acquisition even when staff repeat confirmation concurrently',async()=>{
    const c=await make('I need a dentist')
    const results=await Promise.all([classify(c.id,c.messages[0].id,'NEW_PATIENT'),classify(c.id,c.messages[0].id,'NEW_PATIENT')])
    expect(results.map(r=>r.status)).toEqual([200,200])
    const leads=await db.lead.findMany({where:{externalSubmissionId:'contact:'+c.phoneNumber}})
    expect(leads).toHaveLength(1)
    expect(leads[0].acquisitionCategory).toBe('NEW_PATIENT')
    expect(leads[0].phone).toBeNull()
    expect((await db.aiConversation.findUniqueOrThrow({where:{id:c.id}})).acquisitionLeadId).toBe(leads[0].id)
  })
  it('rejects staff verification when an unread newer message arrived',async()=>{
    const c=await make('Hello')
    await db.aiMessage.create({data:{conversationId:c.id,role:'USER',content:'I am applying for a job',createdAt:new Date(Date.now()+1000)}})
    expect((await classify(c.id,c.messages[0].id,'NEW_PATIENT')).status).toBe(409)
    expect(await db.lead.count({where:{externalSubmissionId:'contact:'+c.phoneNumber}})).toBe(0)
  })
})
