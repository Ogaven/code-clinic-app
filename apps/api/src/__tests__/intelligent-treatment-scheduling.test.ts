import {describe,it,expect} from 'vitest'
import {findTreatmentSlots,summarizeChairCapacity,pilotConfigSchema,type SlotInputs} from '../utils/intelligent-treatment-scheduling'
const day='2026-12-21',t=(s:string)=>Date.parse(day+'T'+s+':00+03:00')
const config={resources:[{id:'chair',name:'Chair A',kind:'CHAIR' as const,windows:[{startAt:new Date(t('08:00')).toISOString(),endAt:new Date(t('17:00')).toISOString()}]},{id:'equipment',name:'Scanner',kind:'EQUIPMENT' as const,windows:[{startAt:new Date(t('09:00')).toISOString(),endAt:new Date(t('12:00')).toISOString()}]},{id:'assistant',name:'Assistant A',kind:'ASSISTANT' as const,windows:[{startAt:new Date(t('08:00')).toISOString(),endAt:new Date(t('17:00')).toISOString()}]}],profiles:[{serviceId:'00000000-0000-4000-8000-000000000001',qualifiedDoctorIds:['00000000-0000-4000-8000-000000000002'],chairIds:['chair'],equipmentIds:['equipment'],assistantIds:['assistant'],minimumDurationMins:90}]}
const shift={dayOfWeek:1,isOpen:true,openTime:'08:00',closeTime:'17:00',breaks:[]}
function input(overrides:Partial<SlotInputs>={}):SlotInputs{return {doctorId:'doctor',patientId:'patient',durationMins:90,readyFrom:day,preference:{startDate:day,endDate:day,earliestTime:'08:00',latestTime:'17:00'},now:t('07:00'),profile:config.profiles[0],resources:config.resources,clinic:[shift],doctor:[shift],special:[],blocks:[],occupancy:[],...overrides}}
describe('intelligent treatment scheduling',()=>{
 it('finds full duration within assistant, chair, equipment, clinic and doctor windows',()=>{const r=findTreatmentSlots(input());expect(r.slots[0]).toEqual({start:t('09:00'),end:t('10:30'),resourceIds:['chair','equipment','assistant']});expect(r.slots.every(s=>s.end<=t('12:00')&&s.end-s.start===90*60000)).toBe(true)})
 it('does not overlap patient, clinician, resource or unallocated appointments, even across dates',()=>{
  for(const busy of [{doctorId:'doctor',patientId:'other',resourceIds:['other']},{doctorId:'other',patientId:'patient',resourceIds:['other']},{doctorId:'other',patientId:'other',resourceIds:['chair']},{doctorId:'other',patientId:'other',resourceIds:[]}]){
   expect(findTreatmentSlots(input({occupancy:[{...busy,start:t('08:30'),end:t('11:00')}]})).slots).toEqual([])
  }
 })
 it('respects breaks and blocks, holidays, absent and unsupported schedules and lab release dates',()=>{
  expect(findTreatmentSlots(input({doctor:[{...shift,breaks:[{start:'09:30',end:'11:00'}]}]})).slots).toEqual([])
  expect(findTreatmentSlots(input({blocks:[{start:t('10:00'),end:t('12:00')}]})).slots).toEqual([])
  expect(findTreatmentSlots(input({special:[{date:new Date(day),type:'DAY_OFF',openTime:null,closeTime:null}]})).slots).toEqual([])
  expect(findTreatmentSlots(input({doctor:[]})).excludedDays).toBe(1)
  expect(findTreatmentSlots(input({doctor:[{...shift,slots:['09:00']}]})).excludedDays).toBe(1)
  expect(findTreatmentSlots(input({readyFrom:'2026-12-22'})).slots).toEqual([])
 })
 it('counts booked chair time only within configured windows, never fabricating actual utilization',()=>{
  expect(summarizeChairCapacity(config,[{startAt:new Date(t('09:00')),endAt:new Date(t('10:30')),schedulingResourceIds:['chair']}],{start:t('08:00'),end:t('17:00')})).toMatchObject({configuredChairMinutes:540,bookedChairMinutes:90,unusedConfiguredChairMinutes:450,scheduledUtilizationPct:16.7})
  expect(summarizeChairCapacity({resources:[],profiles:[]},[],{start:t('08:00'),end:t('17:00')}).scheduledUtilizationPct).toBeNull()
 })
 it('rejects invalid resource types and impossible windows',()=>{expect(pilotConfigSchema.safeParse({...config,profiles:[{...config.profiles[0],chairIds:['equipment']}]}).success).toBe(false);expect(pilotConfigSchema.safeParse(config).success).toBe(true)})
})
