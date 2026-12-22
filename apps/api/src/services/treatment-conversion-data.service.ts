import { prisma } from '../lib/prisma'
import { buildTreatmentConversion, type ConversionMode } from './treatment-conversion.service'

const REPORT_EVENTS=['COORDINATION_UPDATED','CLINICAL_REVIEW_CLEARED','TREATMENT_PRESENTED','TREATMENT_APPOINTMENT_BOOKED','FOLLOW_UP_UPDATED','FOLLOW_UP_COMPLETED','FOLLOW_UP_RESCHEDULED','FOLLOW_UP_DISMISSED']
const VIEW_KEYS=['cohort','accepted','unbooked','next-visit','overdue','review','undocumented','all']

// Calculate over the complete filtered scope, but load patient and billing
// details only for the displayed page. Summary consumers (executive report)
// do not query patient names, production entries, invoices or payments.
export async function loadTreatmentConversion(input: {
  start: Date | null; end: Date | null; mode: ConversionMode;
  doctorId?: string; coordinatorId?: string; category?: string;
  includeDetails?: boolean; now?: Date; view?: string; page?: number;
}) {
  const serviceFilter = input.category ? await prisma.service.findMany({ where: { category: input.category }, select: { id: true } }) : null
  const scope = {
    ...(input.doctorId ? { doctorId: input.doctorId } : {}),
    ...(input.coordinatorId ? { coordinatorId: input.coordinatorId } : {}),
    ...(serviceFilter ? { serviceId: { in: serviceFilter.map(s=>s.id) } } : {}),
  }
  const plans = await prisma.treatmentPlan.findMany({
    where: scope,
    select: {
      id:true,patientId:true,doctorId:true,coordinatorId:true,serviceId:true,createdAt:true,
      status:true,patientDecision:true,clinicalReviewRequired:true,followUpAt:true,quantity:true,costPerUnit:true,discount:true,
      patient:{select:{isActive:true}},
      appointments:{select:{id:true,patientId:true,status:true,startAt:true,endAt:true,createdAt:true,createdById:true}},
      coordinationEvents:{where:{eventType:{in:REPORT_EVENTS}},select:{treatmentPlanId:true,eventType:true,createdAt:true,previousValues:true,newValues:true}},
    },
    orderBy:[{createdAt:'desc'},{id:'asc'}],
  })
  // Only explicitly linked appointments for the same patient count.
  const scoped=plans.map(p=>({...p,appointments:p.appointments.filter(a=>a.patientId===p.patientId)}))
  const result=buildTreatmentConversion(scoped,plans.flatMap(p=>p.coordinationEvents),input)
  const pageSize=50
  const view=VIEW_KEYS.includes(input.view??'')?input.view!:'cohort'
  const page=Math.max(1,Math.min(100000,Math.floor(input.page||1)))
  if(!input.includeDetails)return {summary:result.summary,rows:[],filters:{doctors:[],coordinators:[],categories:[]},totalRows:0,page,pageSize,view}
  const filtered=result.rows.filter(row=>view==='all'||(view==='cohort'&&row.cohort)||(view==='accepted'&&row.cohort&&row.decision==='Accepted')||
    (view==='unbooked'&&row.schedulingState==='ready-to-book')||(view==='next-visit'&&row.schedulingState==='next-visit')||
    (view==='overdue'&&row.overdue)||(view==='review'&&row.historicalReview)||(view==='undocumented'&&row.recordCreatedInWindow&&!row.presentationEvidenceAt))
  const pageRows=filtered.slice((page-1)*pageSize,page*pageSize)
  const [details,services,staff,doctors]=await Promise.all([
    prisma.treatmentPlan.findMany({
      where:{...scope,id:{in:pageRows.map(r=>r.id)}},
      select:{
        id:true,patientId:true,doctorId:true,coordinatorId:true,serviceId:true,toothNumber:true,createdAt:true,status:true,patientDecision:true,followUpAt:true,
        patient:{select:{firstName:true,lastName:true}},
        doctor:{select:{user:{select:{firstName:true,lastName:true}}}},
        clinicalProductionEntries:{select:{id:true,patientId:true,treatmentPlanId:true,deliveredAt:true,kind:true,approvalStatus:true}},
        appointments:{select:{patientId:true,
          clinicalProductionEntries:{select:{id:true,patientId:true,treatmentPlanId:true,deliveredAt:true,kind:true,approvalStatus:true}},
          invoice:{select:{id:true,patientId:true,status:true,createdAt:true,payments:{select:{patientId:true,paidAt:true}}}},
        }},
      },
    }),
    prisma.service.findMany({select:{id:true,name:true,category:true}}),
    prisma.user.findMany({where:{role:{in:['ADMIN','RECEPTIONIST']}},select:{id:true,firstName:true,lastName:true,isActive:true}}),
    prisma.doctor.findMany({select:{id:true,user:{select:{firstName:true,lastName:true}}}}),
  ])
  const servicesById=new Map(services.map(s=>[s.id,s]))
  const staffById=new Map(staff.map(s=>[s.id,`${s.firstName} ${s.lastName}${s.isActive?'':' (inactive)'}`]))
  const planById=new Map(details.map(p=>[p.id,p]))
  const originalById=new Map(scoped.map(p=>[p.id,p]))
  const rows=pageRows.flatMap(r=>{
    const p=planById.get(r.id)
    const original=originalById.get(r.id)
    // Recheck identity and scope between summary and detail reads. If
    // a case was relinked/deleted mid-request, do not expose mismatched details.
    if(!p||!original||p.patientId!==original.patientId||p.doctorId!==original.doctorId||p.coordinatorId!==original.coordinatorId||p.serviceId!==original.serviceId)return []
    const service=p.serviceId?servicesById.get(p.serviceId):undefined
    const appointments=p.appointments.filter(a=>a.patientId===p.patientId)
    const production=[...p.clinicalProductionEntries,...appointments.flatMap(a=>a.clinicalProductionEntries)]
      .filter(x=>x.patientId===p.patientId&&(x.treatmentPlanId===null||x.treatmentPlanId===p.id)&&x.approvalStatus==='APPROVED'&&x.kind==='DELIVERY')
    const invoices=appointments.flatMap(a=>a.invoice&&a.invoice.patientId===p.patientId&&!['CANCELLED','DRAFT'].includes(a.invoice.status)?[a.invoice]:[])
    const dates=(values:Date[])=>[...new Set(values.map(x=>x.toISOString()))].sort()
    return [{...r,patientId:p.patientId,patientName:`${p.patient.firstName} ${p.patient.lastName}`,doctorId:p.doctorId,
      doctorName:p.doctor?`${p.doctor.user.firstName} ${p.doctor.user.lastName}`:'Unassigned',
      coordinatorName:p.coordinatorId?staffById.get(p.coordinatorId)??'Former staff':'Unassigned',
      treatmentName:service?.name??'Unclassified treatment',category:service?.category??null,toothNumber:p.toothNumber,
      status:p.status,currentDecision:p.patientDecision,followUpAt:p.followUpAt,planCreatedAt:p.createdAt,
      // Dates only: delivery evidence is not full treatment completion and
      // invoice/payment totals cannot be allocated to one procedure safely.
      deliveryEvidenceDates:dates(production.map(x=>x.deliveredAt)),
      invoiceDates:dates(invoices.map(x=>x.createdAt)),
      paymentDates:dates(invoices.flatMap(x=>x.payments.filter(y=>y.patientId===p.patientId).map(y=>y.paidAt))),
    }]
  })
  return {summary:result.summary,rows,totalRows:filtered.length,page,pageSize,view,filters:{
    doctors:doctors.map(d=>({id:d.id,name:`${d.user.firstName} ${d.user.lastName}`})),
    coordinators:staff.map(s=>({id:s.id,name:staffById.get(s.id)!})),
    categories:[...new Set(services.map(s=>s.category).filter(Boolean))].sort(),
  }}
}
