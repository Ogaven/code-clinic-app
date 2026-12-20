import { prisma } from '../lib/prisma'
import { buildTreatmentConversion, type ConversionMode } from './treatment-conversion.service'

// Explicit links only; no patient-name/phone matching and no treatment-to-
// invoice value attribution. Detail dates simply show evidence on the linked
// appointment. A multi-procedure invoice is not allocated to this procedure.
export async function loadTreatmentConversion(input: {
  start: Date | null; end: Date | null; mode: ConversionMode;
  doctorId?: string; coordinatorId?: string; category?: string;
  includeDetails?: boolean; now?: Date;
}) {
  const serviceFilter = input.category ? await prisma.service.findMany({ where: { category: input.category }, select: { id: true } }) : null
  const plans = await prisma.treatmentPlan.findMany({
    where: {
      ...(input.doctorId ? { doctorId: input.doctorId } : {}),
      ...(input.coordinatorId ? { coordinatorId: input.coordinatorId } : {}),
      ...(serviceFilter ? { serviceId: { in: serviceFilter.map(s=>s.id) } } : {}),
    },
    select: {
      id:true, patientId:true, doctorId:true, coordinatorId:true, serviceId:true, toothNumber:true, createdAt:true,
      status:true, patientDecision:true, clinicalReviewRequired:true, followUpAt:true, quantity:true,costPerUnit:true,discount:true,
      patient: { select: { isActive:true, firstName:true, lastName:true } },
      doctor: { select: { user: { select: { firstName:true,lastName:true } } } },
      appointments: { select: { id:true, patientId:true,status:true,startAt:true,endAt:true,createdAt:true,createdById:true,
        invoice: { select: { id:true,patientId:true,status:true,createdAt:true,payments:{select:{patientId:true,paidAt:true}} } },
      } },
      coordinationEvents: { select: { treatmentPlanId:true,eventType:true,createdAt:true,previousValues:true,newValues:true } },
      clinicalProductionEntries: { select: { patientId:true,deliveredAt:true,kind:true,approvalStatus:true } },
    },
    orderBy: [{ createdAt:'desc' },{id:'asc'}],
  })
  // Mismatched patient links must not contribute booking evidence, financial
  // dates, or eligibility. This applies even if a legacy row has a plan ID.
  const scoped = plans.map(p=>({...p,appointments:p.appointments.filter(a=>a.patientId===p.patientId)}))
  const result = buildTreatmentConversion(scoped,plans.flatMap(p=>p.coordinationEvents),input)
  if (!input.includeDetails) return { summary: result.summary, rows:[], filters: { doctors:[], coordinators:[], categories:[] } }
  const [services,staff,doctors] = await Promise.all([
    prisma.service.findMany({select:{id:true,name:true,category:true}}),
    prisma.user.findMany({where:{role:{in:['ADMIN','RECEPTIONIST']},isActive:true},select:{id:true,firstName:true,lastName:true}}),
    prisma.doctor.findMany({select:{id:true,user:{select:{firstName:true,lastName:true}}}}),
  ])
  const servicesById=new Map(services.map(s=>[s.id,s]))
  const staffById=new Map(staff.map(s=>[s.id,`${s.firstName} ${s.lastName}`]))
  const planById=new Map(scoped.map(p=>[p.id,p]))
  const rows=result.rows.map(r=>{
    const p=planById.get(r.id)!
    const service=p.serviceId ? servicesById.get(p.serviceId) : undefined
    // Only expose event dates, not inferred per-procedure production/invoice
    // amounts. A delivery is not proof of complete multi-visit treatment.
    const production=(p.clinicalProductionEntries ?? []).filter(x=>x.patientId===p.patientId && x.approvalStatus==='APPROVED' && x.kind==='DELIVERY')
    const invoices=p.appointments.flatMap(a=>a.invoice && a.invoice.patientId===p.patientId && !['CANCELLED','DRAFT'].includes(a.invoice.status)?[a.invoice]:[])
    const dates=(values:Date[])=>[...new Set(values.map(x=>x.toISOString()))].sort()
    return {...r,patientId:p.patientId,patientName:`${p.patient.firstName} ${p.patient.lastName}`,doctorId:p.doctorId,
      doctorName:p.doctor?`${p.doctor.user.firstName} ${p.doctor.user.lastName}`:'Unassigned',
      coordinatorName:p.coordinatorId?staffById.get(p.coordinatorId)??'Former/inactive staff':'Unassigned',
      treatmentName:service?.name??'Unclassified treatment',category:service?.category??null,toothNumber:p.toothNumber,
      status:p.status,currentDecision:p.patientDecision,followUpAt:p.followUpAt,planCreatedAt:p.createdAt,
      deliveryEvidenceDates:dates(production.map(x=>x.deliveredAt)),
      invoiceDates:dates(invoices.map(x=>x.createdAt)),
      paymentDates:dates(invoices.flatMap(x=>x.payments.filter(y=>y.patientId===p.patientId).map(y=>y.paidAt))),
    }
  })
  return {summary:result.summary,rows,filters:{doctors:doctors.map(d=>({id:d.id,name:`${d.user.firstName} ${d.user.lastName}`})),
    coordinators:staff.map(s=>({id:s.id,name:`${s.firstName} ${s.lastName}`})),
    categories:[...new Set(services.map(s=>s.category).filter(Boolean))].sort()}}
}
