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
  doctors: DentistRow[]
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
    validationReliable: boolean
    validationMessage: string
  }
  production: { readiness: Readiness; forecast: { expectedUGX: number; lowUGX: number; highUGX: number; perVisitUGX: number; method: string } | null }
  noShowRisk: { readiness: Readiness; overallRatePercent: number; items: Array<{ appointmentId: string; patientName: string; serviceName: string; day: string; startAt: string; riskPercent: number; lowPercent: number; highPercent: number; basisSize: number; reasons: string[]; href: string }> }
  overrunRisk: { readiness: Readiness; items: Array<{ appointmentId: string; patientName: string; serviceName: string; day: string; startAt: string; riskPercent: number; lowPercent: number; highPercent: number; basisSize: number; href: string }> }
  gaps: { method: string; totalMinutes: number; items: Array<{ doctorId: string; doctorName: string; day: string; start: string; end: string; minutes: number }> }
}

export type Task = { id: string; approvalStatus: string | null; status: string; assignedToId: string | null }

export type ActionItem = {
  evidenceKey: string
  type: 'FILL_SLOT' | 'SCHEDULE_TREATMENT' | 'SEND_REMINDER' | 'RESCHEDULE_APPOINTMENT' | 'RECALL_PATIENT' | 'REBOOK_PATIENT'
  title: string
  detail: string
  priority: 'high' | 'medium' | 'low'
  valueUGX: number | null
  when: string | null
  links: Array<{ label: string; href: string }>
  candidates?: Array<{ patientId: string; patientName: string; reason: string; source: string; href: string; contactNote?: string | null }>
  draft?: string
  task: Task | null
}

export type Actions = {
  generatedAt: string
  actions: ActionItem[]
  summary: {
    openSlots: number; openMinutes: number; unscheduledTreatmentUGX: number; unscheduledTreatments: number; activeWaitlist: number; recallWithoutBooking: number
    acceptedUnscheduled?: number; acceptedUnscheduledPatients?: number; acceptedUnscheduledUGX?: number; awaitingDecisionPatients?: number; onHoldUntilFollowUp?: number; missedNotRebooked?: number
  }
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

export type DentistRow = {
  doctorId: string; name: string; availableMinutes: number; occupiedMinutes: number; utilizationPercent: number | null
  openDays: number; absentDays: number; profileScheduleDays: number; attended: number; noShows: number; cancellations: number; productionUGX: number
  bookedMinutes?: number; measuredTreatmentMinutes?: number; timedVisits?: number; medianProcedureMinutes?: number | null; medianBookedMinutes?: number | null
  overruns?: number; attendanceRatePercent?: number | null; plansPresented?: number; plansAccepted?: number; acceptanceRatePercent?: number | null
  productionPerAvailableHourUGX?: number | null; openActions?: number; completedActions?: number
}

export type BriefingPeriod = 'yesterday' | 'today' | 'tomorrow' | 'week' | 'month'

export type Opportunity = { key: string; title: string; detail: string; count: number; valueUGX: number | null; section: string; priority: 'high' | 'medium' | 'low' }

export type Briefing = {
  period: BriefingPeriod; label: string; headline: string; startDate: string; endDate: string; today: string
  timeframe: 'past' | 'current' | 'future'; mood: 'good' | 'warn' | 'neutral'; closed?: boolean; sessionsOver?: boolean
  narrative: string[]; notes: string[]
  hero: { kind: 'production' | 'scheduled'; label: string; valueUGX: number; goalUGX: number | null; gapUGX: number | null; percentOfGoal: number | null }
  goal: {
    configured: boolean; businessUGX: number | null; operationalUGX: number | null; achievedPercent: number | null; remainingUGX: number | null
    projectedUGX: number; projectedPercent: number | null; remainingWorkingDays: number; closedDays: number; sources: string[]
    days: Array<{ day: string; businessGoalUGX: number | null; operationalGoalUGX: number | null; closed: boolean; source: string }>
  }
  scheduled: { totalUGX: number; planLinkedUGX: number; standardFeeUGX: number; planLinkedVisits: number; standardFeeVisits: number; unpricedVisits: number; plansCounted: number; aheadUGX: number }
  /** status distinguishes missing entries (INCOMPLETE) from a genuine zero (ZERO). */
  production: { approvedUGX: number; pendingCount: number; pendingUGX: number; completedVisitsWithoutEntry: number; status?: 'RECORDED' | 'INCOMPLETE' | 'ZERO' | 'NOT_YET' }
  /** booked = unique patients; appointments = appointment count. */
  patients: { booked: number; appointments?: number; ahead: number; appointmentsAhead?: number; attended: number; noShows: number; unconfirmed: number; newPatients: number }
  /** denominator = attended + missed (resolved visits). */
  attendance: { attended: number; noShows: number; ratePercent: number | null; unresolved: number; denominator?: number; targetPercent: number | null }
  capacity: { availableMinutes: number; normalMinutes: number; freeMinutesRemaining: number; unusedMinutes: number; lostToAbsenceMinutes: number; sessionsFinished: boolean; utilisationPercent: number | null; targetPercent: number | null }
  treatment: { presented: number; accepted: number; acceptanceRatePercent: number | null; targetPercent: number | null }
  unscheduled: { acceptedCount: number; acceptedPatientCount: number; acceptedUGX: number; plannedCount: number; plannedPatientCount: number; plannedUGX: number; onHoldCount: number; totalCount: number; totalPatientCount: number; totalUGX: number }
  satisfaction: { averageRating: number | null; responses: number; lowRatings: number; targetRating: number | null }
  collections: { recorded: boolean; collectedUGX: number; invoicedUGX: number; outstandingUGX: number; targetPercent: number | null; collectionPercent: number | null }
  opportunities: Opportunity[]
  topFindings: Array<{ key: string; title: string; metric: string; severity: 'info' | 'warning' | 'critical'; category: string; records: number }>
  generatedAt: string
}

export type GoalTargets = {
  treatmentAcceptancePercent: number | null; attendancePercent: number | null; capacityUtilisationPercent: number | null
  satisfactionRating: number | null; collectionPercent: number | null
}
export type GoalVersion = {
  id: string; effectiveFrom: string; dailyProductionUGX: number[]; targets: GoalTargets; note: string | null
  status: 'PENDING' | 'APPROVED' | 'REJECTED'; proposedByName: string; proposedAt: string; decidedByName: string | null; decidedAt: string | null; decisionNote: string | null
}
export type DayOverride = { id: string; date: string; goalUGX: number; reason: string; status: 'PENDING' | 'APPROVED' | 'REJECTED'; proposedByName: string; proposedAt: string; decidedByName: string | null; decidedAt: string | null }
export type GoalsPayload = {
  today: string; canSaveDirectly?: boolean; source: 'VERSION' | 'LEGACY' | 'NONE'; current: GoalVersion | null; upcoming: GoalVersion | null; dailyProductionUGX: number[] | null; targets: GoalTargets | null
  implied: { weekly: number; monthly: number; annual: number; monthLabel: string; year: number } | null
  monthGoalAfterClosuresUGX: number | null
  pending: GoalVersion[]; history: GoalVersion[]; overrides: DayOverride[]; upcomingClosures: Array<{ date: string; note: string | null }>
}

export type ImpactPayload = {
  month: string; startDate: string; endDate: string; attributionWindowDays: number
  attribution: { appointmentsRecovered: number; recoveredAttended: number; reactivatedAttended: number; bookedTreatmentAttended: number; remindedAttended: number; slotsFilled: number; hoursFilled: number; treatmentsBooked: number; patientsReactivated: number; deliveredValueUGX: number; deliveredEntries: number; collectedUGX: number | null }
  activity: { recommendationsCreated: number; approved: number; rejected: number; completed: number; medianHoursToDecision: number | null; medianHoursToComplete: number | null; openApproved: number; awaitingApproval: number }
  potential: { openRecommendationValueUGX: number; note: string }
  context: { clinicProductionThisMonthUGX: number; clinicProductionLastMonthUGX: number; note: string }
  collectionsRecorded: boolean
  outcomes: Array<{ taskId: string; type: string; recordId: string; at: string; minutes?: number; valueUGX?: number; recommendation: string }>
  trend: Array<{ month: string; outcomes: number; deliveredUGX: number; hoursFilled: number }>
  rules: string[]
}

export type FinancialPayload = {
  startDate: string; endDate: string
  approvedProductionUGX: number; approvedEntries: number; pendingProductionUGX: number; pendingEntries: number
  invoicedUGX: number; invoices: number; collectionsRecorded: boolean; collectedUGX: number | null; payments: number
  outstandingUGX: number; outstandingInvoices: number
  paymentMethods: Array<{ method: string; amountUGX: number; count: number }>
  invoiceStatus: Array<{ status: string; count: number; totalUGX: number }>
  trend: Array<{ month: string; approvedUGX: number; invoicedUGX: number; collectedUGX: number | null }>
  definitions: Array<{ term: string; meaning: string }>
  collectionsExplanation: string | null
}

export type ExperiencePayload = {
  startDate: string; endDate: string; responses: number; averageRating: number | null
  distribution: Array<{ rating: number; count: number }>; withComments: number
  lowRatings: Array<{ id: string; rating: number; comment: string | null; channel: string; submittedAt: string; patientName: string; dentist: string | null; href: string }>
  lowRatingCount: number
  recentComments: Array<{ rating: number; comment: string | null; submittedAt: string }>
  trend: Array<{ weekStart: string; responses: number; averageRating: number | null }>
  reviewRequests: { active: boolean; byStatus: Record<string, number> }
  guardrail: string
}

export type GrowthPayload = {
  startDate: string; endDate: string; newPatients: number; newBySource: Array<{ source: string; count: number }>
  patientsSeen: number; firstVisits: number; returningPatientsSeen: number
  recall: Record<string, number>; recallDueWithoutBooking: number
  leads: { total: number; byStatus: Record<string, number> }
}

export type DentistsPayload = {
  startDate: string; endDate: string
  clinic: { availableMinutes: number; occupiedMinutes: number; utilizationPercent: number | null; productionUGX: number }
  dentists: DentistRow[]
  fairness: string[]
}

export type AdvisorAnswer = {
  intent: string; period: BriefingPeriod; basis: 'CLINIC_RECORDS' | 'AI_FROM_AGGREGATES'
  answer: string[]; figures: Array<{ label: string; value: string }>; links: Array<{ label: string; section: string; period: BriefingPeriod }>
}
