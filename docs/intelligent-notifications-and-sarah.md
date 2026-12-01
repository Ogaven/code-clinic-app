# Intelligent notifications, Sarah and the Practice Intelligence workspace

Management user guide and maintenance notes (release 2026.12).

## For management: what changed

### Practice Intelligence workspace
- The large blue banner stays on the main **Overview** dashboard only.
- Inside **AI Practice Intelligence → Daily Briefing** there is now a compact
  blue briefing card (Yesterday, Today, Tomorrow, This week, This month) and an
  analytics dashboard underneath: ten KPI cards, progress towards the goal,
  dentist time, treatment waiting to be scheduled and where scheduled value
  comes from. Every card opens the matching section.
- The section menu stays visible while you scroll, and switching sections
  always brings the new section into view.

### Business Goals
- If you have goal-management authority (every administrator by default),
  the button reads **Save changes**. You confirm once, and the goals apply
  from the effective date. History and the audit log record the save.
- To make an administrator a *delegated* user (changes go for approval
  instead), switch off **Business Goals: save directly** for that person in
  **Admin → Staff permissions**. Their button reads **Submit for approval**,
  and you approve or reject it on the same page.
- Amounts are shown with thousands separators. Goals still cannot start in
  the past, so earlier reports keep the goal that applied at the time.

### Notifications (the bell)
- Categories: Practice Intelligence, Business performance, Appointments,
  Treatment opportunities, Staff tasks, Patient experience, Achievements and
  System updates. Use the chips to filter, **Unread only**, **Mark all read**,
  or open **Notification history** for everything.
- Every notification has **View details** (opens the exact page and period)
  and, where it carries figures, **Ask Sarah**.
- **Settings (gear icon)**: choose your own categories, briefings and phone
  alerts. Administrators also set the **clinic briefing schedule**, alert
  thresholds and repeat cooldown, and can **Preview** or **Send me** any
  briefing.

### Scheduled briefings (Kampala time, defaults)
| Briefing | When | Who |
|---|---|---|
| Morning | 07:00 | Management; reception (no money); each dentist with patients booked |
| Midday | 12:00 | Management |
| Tomorrow's preparation | 16:00 | Management; reception (confirmations) |
| End of day | after the last dentist session (20:00 fallback) | Management |
| Weekly summary | Monday 07:30 (last week vs the week before) | Management |
| Monthly summary | 1st of the month 08:00 (last month vs the month before) | Management |

Briefings are built from clinic records with fixed templates (no AI), skip
clinic closures (days off in the calendar), and respect each person's
preferences.

### Event alerts
Goal achieved (day, week, month); significant shortfall (from midday);
open dentist time; tomorrow's unconfirmed appointments (escalates after
15:00); dentist absence reducing capacity; overlapping appointments; accepted
treatment awaiting scheduling; completed visits without production;
production awaiting approval; low and 5-star patient ratings; overdue staff
tasks (escalated to management after 48 h); verified Practice Intelligence
outcomes. An unchanged condition is never repeated; a changed one waits for
the cooldown; several low-priority items become one digest.

### Sarah
- One floating assistant on every staff screen. She knows the page, section,
  period and filters you are looking at.
- **Ask Sarah** on a notification: what happened, why it matters, the
  supporting figures, a fresh re-check against current records, and next
  steps.
- "How do I…?" questions are answered from the built-in software guide with
  steps, links and **Show me** walkthroughs that highlight the screen.
- Business questions (management only) use the same calculations as
  Practice Intelligence. Each answer is labelled **Verified from clinic
  records**, **Forecast** or **Recommendation**.
- Sarah never changes anything on her own. Changes (submit a recommendation,
  book, update an appointment status, message staff) appear as a card you
  must **Confirm**; permissions are checked again and the action is audited.
  She never contacts patients, approves production or touches invoices.

## Data definitions used everywhere
- **Patients** = unique patients; **appointments** = appointment count.
- **Attendance** = attended ÷ (attended + missed). Visits still awaiting an
  outcome are excluded and shown separately.
- **Booked time** = diary time; **measured treatment time** = Live Flow,
  from going in with the dentist to completion.
- **Production status**: *Records incomplete* (visits lack entries or await
  approval), *Genuine zero* (all recorded, nothing approved), *No completed
  visits yet*.
- **Ready to schedule** (accepted, no appointment) is separate from
  **Awaiting decision** (presented plans).
- Period goals are the sum of each day's goal in force on that day.

## Maintenance (developers)
- Code: `apps/api/src/services/intelligent-notifications/`,
  `apps/api/src/services/assistant/`, `apps/api/src/routes/notifications.ts`,
  `apps/web/components/notifications/`, `apps/web/components/assistant/`.
- **Every feature release must update Sarah's software guide**
  (`apps/api/src/services/assistant/software-guide.ts`): edit affected
  entries, bump `since`, add a `RELEASES` line. `assistant.test.ts` fails if
  a guide link points at a page that does not exist or a walkthrough targets
  a `data-sarah` element that no component renders.
- Scheduler: every 10 minutes, Africa/Kampala. Disable with
  `INTELLIGENT_NOTIFICATIONS_DISABLED=true`. Only in-app notifications and
  existing staff push are produced; no SMS, WhatsApp or calls.
- Optional `ASSISTANT_ACTION_SECRET` signs Sarah's confirmation cards
  (defaults to `JWT_SECRET`).
- Schema: migration `20261201120000_intelligent_notifications` adds four
  nullable columns and one index to `notifications`; listed in
  `scripts/deploy/approved-migrations.json` (applied by the deploy only after a
  verified backup).
