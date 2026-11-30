# AI Practice Intelligence

**Who can use it.** Administrators use it at `/practice-intelligence`. Staff see their own assigned tasks under My assignments.

**Where the figures come from.** Every figure is calculated directly from the clinic's database. A language model is used only for the optional "Summarise this period" text. That summary receives totals only and goes through the central provider router as the `PRACTICE_INSIGHTS` workload.

## Executive briefing (dashboard)

Administrators see the briefing at the top of the Overview dashboard. It has five periods in Kampala time: Yesterday, Today, Tomorrow, This week and This month. Each period has its own headline and a narrative built only from clinic records (`GET /practice-intelligence/briefing?period=`). No language model is involved.

Every card and opportunity links to `/practice-intelligence?period=<period>#<section>`, so the selected period is kept.

**Scheduled treatment value versus approved production.** These two figures are never mixed.

- *Scheduled treatment value* is booked work that has not been delivered yet.
  - A visit linked to a treatment plan carries that plan's undelivered value. The value is shared evenly across the plan's remaining live visits. A multi-visit plan is therefore counted once. A partly completed plan counts only what is left.
  - An unlinked visit is valued at the standard fee of its booked service. The briefing labels this separately.
  - A visit with no price is not counted.
  - Value is never inferred from the number of appointments.
- *Approved production* is completed treatment that a second administrator has approved. It is the primary business measure.

**Collections** are shown only when payment records exist. Today there are none, so collections read "Not recorded", never zero.

## Business Goals

Goals are versioned in `app_settings` (`practice_business_goals_v1`). No schema migration is needed.

- **Daily goals.** Each version holds one daily production goal per weekday. Weekly, monthly and annual goals are calculated from the calendar.
- **Supporting targets.** A version can also hold acceptance, attendance, capacity, satisfaction and collection targets.
- **Approval.** A proposal is inactive until management approves it. The effective date cannot be in the past, so a past day always keeps the goal that applied at the time. Every proposal and decision is written to the audit log (`resource = BUSINESS_GOALS`).
- **One-day overrides.** These need approval too.
- **Closures.** Clinic days off (special days of type `DAY_OFF`) carry no goal.
- **Original goals.** The original weekday and Saturday goals keep applying until the first version takes effect. Once versions exist, the old two-value endpoint is read-only.
- **Business goal versus operational goal.** The *business goal* is the management target. The *capacity-adjusted operational goal* scales it to the dentist time actually available that day, after approved absences and blocked time. It never exceeds the business goal.

## Sections

The workspace groups its sections as follows.

| Group | Sections |
|---|---|
| Today | Daily Briefing, Action Centre, Smart Scheduling (patient finder) |
| Performance | Performance Board, Dentist Performance, Clinical Production, Financial Intelligence |
| Patients | Growth & Retention, Patient Experience |
| Insights | Forecasts & Insights, Intelligence Impact, Ask Your Advisor |
| Setup | Business Goals, Data Quality |

- **Dentist Performance.** Figures are adjusted for each dentist's own available hours, and approved absences reduce availability, not performance. The page shows measured treatment time, attendance, acceptance, production per available hour and assigned actions. Production is never presented as a measure of clinical quality.
- **Smart Scheduling.** Suggested patients come from:
  - accepted but unscheduled plans
  - the waitlist
  - missed appointments not yet rebooked
  - follow-ups that have reached their agreed date
  - recall

  The following are excluded:
  - plans with a future agreed follow-up date
  - declined and on-hold plans
  - patients who already have a later booking

  Each patient's channel preference and opt-outs are shown. Staff approve every contact and booking.
- **Intelligence Impact.** An outcome counts only when it is linked to an *approved* recommendation and recorded after that approval, within 60 days. Each appointment, production entry or payment is credited once, to the earliest approval. Delivered value counts approved production only, from visits booked after the approval. Open recommendations are shown as potential value, not earned revenue. Clinic-wide trends are shown as context and are not attributed.
- **Ask Your Advisor.** Recognised questions are answered deterministically from the same calculations, with links to the supporting section. Other questions go through the central provider router (`PRACTICE_INSIGHTS`) with aggregate figures only.

## Appointment lifecycle

The six canonical stages are:

**Booked → Confirmed → Arrived → Seated → Completed → Checked out**

Every stored status maps onto exactly one stage, so existing workflows keep working unchanged.

| Stage | Stored statuses |
|---|---|
| Booked | `PENDING` |
| Confirmed | `CONFIRMED` |
| Arrived | `ARRIVED`, `CHECKED_IN`, `WAITING` |
| Seated | `IN_OPERATORY`, `IN_CHAIR`, `WITH_PROVIDER`, `IN_PROGRESS` |
| Completed | `SESSION_COMPLETE`, `READY_CHECKOUT`, `CHECKOUT`, `COMPLETED` |
| Checked out | `DEPARTED` |

Outside the six stages: `CANCELLED` (Cancelled), `CANCELLED_RESCHEDULED` and `RESCHEDULED` (Rescheduled), `NO_SHOW` (No-show), and `IMPORTED` (excluded from reporting).

Rules enforced by the API:

- **No-show timing.** A no-show can only be recorded at least 15 minutes after the scheduled start. It is refused for a patient who has already arrived.
- **Repeated status.** Submitting the status an appointment already has changes nothing. No notification, invoice or attendance event is repeated.
- **Timestamps.** The first arrival and first seating times are kept. Checkout records the final departure time.
- **Status history.** Every real status change writes a structured audit row: `resource = APPOINTMENT_STATUS`, with the previous status, the new status, who made the change, when, and an optional `reason`.
- **Booking conflicts.** New bookings now follow the conflict setting in Booking Settings. Staff can still book an overlap deliberately; the booking drawer asks first, and the override is audited.

Walk-ins and emergencies are visits created on the spot, between two hours before the start and the end of the visit. They count as attended and are reported separately. Records entered after the visit ended are not walk-ins.

## Capacity

Available time follows each dentist's effective schedule. It uses the same precedence as the booking engine:

1. Per-day schedule rows, if the dentist has any.
2. Otherwise, the profile days and hours.

Configured breaks, blocked time and clinic `DAY_OFF` days are then subtracted. Days that use profile hours are flagged for confirmation in Data Quality.

Appointments are measured by their actual length. A fixed 30-minute slot is never assumed. The figure of 276 visits a week is shown as a reference only, not as a target.

## Forecasts

Forecasts are withheld until the history is sufficient:

| Forecast | Requires |
|---|---|
| Attendance | 6 weeks of outcomes and 100 resolved appointments |
| Production | 4 weeks of approved production and 30 attended visits |
| Overrun risk | 15 timed visits |

When a requirement is not met, the page lists what is missing instead of showing a number.

The attendance forecast is backtested on the previous 4 weeks. Each week is predicted using only bookings made before that week began.

## Action Centre safety

Approving an item assigns work to staff; it does not carry the work out. Practice Intelligence never sends a message, books, moves or cancels an appointment, or changes billing. Autonomous actions are off. Reminder drafts are shown for staff to copy into their normal channel.

## Data-quality root causes (November 2026)

- **Incomplete schedules.** Two of five dentists showed incomplete schedules, with 14 incomplete days. The readiness audit required seven explicit day rows. The booking engine instead falls back to profile hours for dentists with no rows. 14 = 2 dentists × 7 missing days. The guided confirmation saves the hours exactly as the administrator confirms them.
- **Overlapping minutes.** There were 690 overlapping minutes. `POST /scheduling/appointments` never checked for conflicts, even though Booking Settings said conflict checking was on; only rescheduling checked. New bookings are now checked. Existing overlaps are listed for review and are not changed automatically.
- **Zero approved production.** The only way to record production was a form that needed typed patient and appointment IDs. Completed visits are now listed with a prefilled entry. Each entry still needs a second administrator's approval. Production is never inferred from invoices or prices.
- **Zero collections.** No screen in the app records a payment. Live checkout collects a payment method, but `POST /accounts/invoices` ignores it and saves the invoice as a draft. Payment rows can only arrive through QuickBooks sync, which is not connected. This was not changed, because it requires a billing decision.
