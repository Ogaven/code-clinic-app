import { describe,it,expect } from 'vitest'
import { suggestEnquiry } from './conversation-classification'
describe('conversation classification',()=>{
  it.each([
    ['Hi there','PENDING'], ['Can I apply for a job?','SPAM_JOBS'],
    ['We supply dental products','SPAM_JOBS'], ['Can you send my invoice?','EXISTING_PATIENT'],
    ['When is my next appointment?','EXISTING_PATIENT'], ['How do I get a receipt?','ADMIN_ENQUIRY'],
    ['Where is your location?','ADMIN_ENQUIRY'], ['I have toothache','NEW_PATIENT'],
    ['Can I book an appointment?','NEW_PATIENT'], ['crypto investment with guaranteed returns','SPAM_JOBS'],
  ])('suggests a category for %s',(msg,category)=>expect(suggestEnquiry([msg]).category).toBe(category))
  it('does not treat a linked patient with an appointment request as acquisition',()=>expect(suggestEnquiry(['book an appointment'],true).category).toBe('EXISTING_PATIENT'))
})
