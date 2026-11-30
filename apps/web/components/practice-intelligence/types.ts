export type Evidence = { kind: 'appointment' | 'patient' | 'doctor' | 'day'; id: string; label: string; href: string }

export type Finding = {
  key: string
  category: 'capacity' | 'attendance' | 'production' | 'treatment' | 'scheduling' | 'data'
  severity: 'info' | 'warning' | 'critical'
  title: string
  detail: string
  metric: string
  evidence: Evidence[]
  evidenceCount: number
  action: { label: string; href: string } | null
}

export type Overview = {
  range: { startDate: string; endDate: string; days: number; doctorId: string | null }
  appointments: {
    booked: number; attended: number; walkIns: number; noShows: number; cancellations: number; lateCancellations: number
    rescheduled: number; unresolvedOutcomes: number
    attendanceRatePercent: number | null; scheduledAttendanceRatePercent: number | null
    noShowRatePercent: number | null; cancellationRatePercent: number | null
    stageCounts: Record<string, number>
    bookedPerWeek: number; weeklyReference: number
    confirmation: { confirmedResolved: number; confirmedNoShow: number; unconfirmedResolved: number; unconfirmedNoShow: number }
  }
  capacity: {
    availableMinutes: number; occupiedMinutes: number; unusedMinutes: number; bookedOutsideAvailabilityMinutes: number
    utilizationPercent: number | null; absentDoctorDays: number; profileScheduleDoctorDays: number
    byDay: Array<{ day: string; availableMinutes: number; occupiedMinutes: number; attended: number }>
  }
  flow: {
    medianWaitMinutes: number | null; waitSamples: number
    medianLatenessMinutes: number | null; lateArrivals: number; arrivalSamples: number
    medianProcedureMinutes: number | null; procedureSamples: number; medianScheduledMinutes: number | null; overruns: number
  }
  production: {
    netApprovedUGX: number; periodGoalUGX: number | null; goalAchievedPercent: number | null; goalsConfigured: boolean
    pendingApprovalCount: number; completedVisits: number; completedVisitsWithoutProduction: number
    byDay: Array<{ day: string; goal: number | null; actual: number }>
  }
  treatment: { presented: number; accepted: number; declined: number; presentedValueUGX: number; acceptedValueUGX: number; acceptanceRatePercent: number | null; acceptedValuePercent: number | null }
  doctors: Array<{
    doctorId: string; name: string; availableMinutes: number; occupiedMinutes: number; utilizationPercent: number | null
    openDays: number; absentDays: number; profileScheduleDays: number; attended: number; noShows: number; cancellations: number; productionUGX: number
  }>
  findings: Finding[]
  overlaps: Array<{ doctorId: string; minutes: number; samePatient: boolean; first: Evidence; second: Evidence }>
  unresolved: Evidence[]
  completedWithoutProduction: Array<Evidence & { patientId: string; deliveredAt: string }>
  generatedAt: string
}

export type Requirement = { label: string; have: number; need: number; met: boolean }
export type Readiness = { ready: boolean; requirements: Requirement[] }

export type Forecast = {
  generatedAt: string
  attendance: {
    readiness: Readiness
    forecast: { expected: number; low: number; high: number; bookedAppointments: number; historicalShowRatePercent: number; method: string } | null
    backtest: Array<{ weekStart: string; predicted: number; low: number; high: number; actual: number }>
    backtestMae: number | null
    backtestCoveragePercent: number | null
  }
  production: { readiness: Readiness; forecast: { expectedUGX: number; lowUGX: number; highUGX: number; perVisitUGX: number; method: string } | null }
  noShowRisk: { readiness: Readiness; overallRatePercent: number; items: Array<{ appointmentId: string; patientName: string; serviceName: string; day: string; startAt: string; riskPercent: number; lowPercent: number; highPercent: number; basisSize: number; reasons: string[]; href: string }> }
  overrunRisk: { readiness: Readiness; items: Array<{ appointmentId: string; patientName: string; serviceName: string; day: string; startAt: string; riskPercent: number; lowPercent: number; highPercent: number; basisSize: number; href: string }> }
  gaps: { method: string; totalMinutes: number; items: Array<{ doctorId: string; doctorName: string; day: string; start: string; end: string; minutes: number }> }
}

export type Task = { id: string; approvalStatus: string | null; status: string; assignedToId: string | null }

export type ActionItem = {
  evidenceKey: string
  type: 'FILL_SLOT' | 'SCHEDULE_TREATMENT' | 'SEND_REMINDER' | 'RESCHEDULE_APPOINTMENT' | 'RECALL_PATIENT'
  title: string
  detail: string
  priority: 'high' | 'medium' | 'low'
  valueUGX: number | null
  when: string | null
  links: Array<{ label: string; href: string }>
  candidates?: Array<{ patientId: string; patientName: string; reason: string; source: string; href: string }>
  draft?: string
  task: Task | null
}

export type Actions = {
  generatedAt: string
  actions: ActionItem[]
  summary: { openSlots: number; openMinutes: number; unscheduledTreatmentUGX: number; unscheduledTreatments: number; activeWaitlist: number; recallWithoutBooking: number }
  autonomousActionsEnabled: boolean
}

export type ScheduleDay = { dayOfWeek: number; isOpen: boolean; openTime: string | null; closeTime: string | null; breaks: Array<{ start: string; end: string }> }

export type DataQuality = {
  generatedAt: string
  window: { startDate: string; endDate: string }
  schedules: { explanation: string; items: Array<{ doctorId: string; name: string; status: 'PROFILE_ONLY' | 'PARTIAL' | 'CONFIRMED'; configuredDays: number; missingDays: number[]; weeklyScheduledHours: number; proposal: ScheduleDay[] }> }
  overlaps: { explanation: string; totalMinutes: number; items: Overview['overlaps'] }
  unresolvedOutcomes: { explanation: string; count: number; items: Evidence[] }
  production: { explanation: string; byStatus: Record<string, number>; completedWithoutEntry: Overview['completedWithoutProduction'] }
  collections: {
    explanation: string; invoicesLast30Days: number; invoicedLast30DaysUGX: number; invoicesByStatus: Record<string, number>
    paymentsLast30Days: number; collectedLast30DaysUGX: number; paymentRecordsAllTime: number; invoicesMarkedPaid: number; billingChangeRequired: boolean
  }
  invalidDurations: number
}

export type Doctor = { id: string; name: string }
