# AI Practice Intelligence

**Who can use it.** Administrators use it at `/practice-intelligence`. Staff see their own assigned tasks under My assignments.

**Where the figures come from.** Every figure is calculated directly from the clinic's database. A language model is used only for the optional "Summarise this period" text. That summary receives totals only and goes through the central provider router as the `PRACTICE_INSIGHTS` workload.

## Sections

| Section | What it answers |
|---|---|
| Overview | Attended vs booked visits, attendance rate, chair time used, approved production vs goal, treatment acceptance, no-shows and cancellations, ranked findings with their records, per-dentist table |
| Capacity & Scheduling | Available vs booked dentist time, time booked outside working hours, waiting time, lateness, procedure duration vs booked time, confirmation vs no-show rates |
| Clinical Production | Approved production by day against daily goals, the goals editor, a queue for recording completed visits, treatment acceptance |
| Forecasts & Insights | Expected attendance and production with 80% ranges, a backtest against past weeks, no-show and overrun risk, known gaps over the next 14 days, all findings |
| Action Centre | Open slots with suggested patients, unscheduled treatment, reminder drafts, reschedule suggestions, recalls, plus approval, assignment and outcome tracking |
| Data Quality | Schedule confirmation, overlapping bookings, past appointments with no outcome, missing production entries, the collections root cause |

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
