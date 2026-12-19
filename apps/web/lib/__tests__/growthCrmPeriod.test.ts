import { describe, it, expect } from 'vitest'
import { dateQuery } from '../../components/receptionist/GrowthCrmCard'
describe('Kampala CRM period',()=>{
  const now = new Date('2026-12-31T22:30:00Z')
  it('resolves local day, month and year across midnight',()=>{
    for(const p of ['today','month','year'] as const) expect(new URLSearchParams(dateQuery(p,now)).get('dateFrom')).toBe('2026-12-31T21:00:00.000Z')
  })
  it('uses Monday as beginning of week',()=>expect(new URLSearchParams(dateQuery('week',now)).get('dateFrom')).toBe('2026-12-27T21:00:00.000Z'))
  it('does not filter all time',()=>expect(dateQuery('all',now)).toBe(''))
})
