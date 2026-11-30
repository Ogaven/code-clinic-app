# Treatment Follow-up (Priority 1): Management Acceptance Checklist

For Dr. Steven Mugabe and clinic management. Tick or amend each item. Anything not ticked stays **provisional** and blocks release.

## 1. Which cases count as "current" (the 30-day rule)

The worklist and the performance figures only count **current** cases. A case is current if **any** of these is true:

- it has a follow-up date booked, or
- the treatment was planned in the last **30 days** (Kampala calendar days), or
- someone has already recorded a follow-up outcome on it, or a dentist has reviewed it.

Older cases with none of these go to **Historical review**. A dentist must review them before staff can follow them up again. Nothing old is activated automatically and no decisions are invented for old records.

- [ ] Approve 30 days, **or** set a different number: ____ days
- [ ] Agree that old cases need a dentist's review before staff contact the patient

## 2. Who can do what (staff permissions)

The system has three relevant account types: Admin, Receptionist and Doctor. It has no separate "Practice Manager" or "Treatment Coordinator" account type. **Recommended safest mapping:**

| Person | Account type | Treatment Pipeline access | Why |
|---|---|---|---|
| Administrator | Admin | Always | Already has full system access |
| Practice manager | **Receptionist**, not Admin | **On** | Admin also gives billing, staff and settings control. Only use Admin if the manager already needs those |
| Treatment coordinator | Receptionist | **On** | Can own cases, record decisions and outcomes, and reschedule |
| Front-desk receptionist without follow-up duties | Receptionist | **Off** | Cannot open the worklist and cannot be made responsible for cases |
| Dentist | Doctor | Always | Sees only their own patients' cases. Is the only person who can clear a clinical review |

How to apply it: **Admin → Staff → Permissions → "Treatment Pipeline"**, set per person.

**Important:** today every receptionist has this access **on by default**. Before release, management should list who keeps it and switch it off for everyone else. Only people with access can be chosen as the responsible person for a case.

- [ ] Approve the mapping above (or amend it)
- [ ] Provide the list of staff who keep Treatment Pipeline access

## 3. Patients who are undecided

After every follow-up with an undecided patient, staff must record **what happens next** (for example "Call Friday with payment plan options"). A follow-up cannot be closed with no next step. The one exception is when the dentist has put the case on clinical hold, which is itself the documented next step.

- [ ] Approve

## 4. Deferred patients ("not now, later")

- The patient's reason must be written down.
- Staff can only set a contact date the **patient agreed to**, and must tick a box confirming that agreement.
- Deferred patients never get routine follow-up reminders and never receive the automated WhatsApp treatment follow-up messages. Contact happens manually at the agreed time.

- [ ] Approve

## 5. Declined patients

- The reason must be written down.
- Declined patients are removed from routine follow-up and are **never** sent automated treatment follow-up or sales messages.

- [ ] Approve

## 6. Performance targets: how they are measured

**Ownership target, 95%.** Of all current cases, the share that has **both** a named responsible person **and** a written next action. Declined, deferred and clinical-hold cases are not counted.

**On-time target, 90%.** Covers follow-ups whose deadline fell in the last 30 days and has already passed.
- *On time* = completed on or before the deadline.
- The total **includes** follow-ups that are still overdue and not done, and deadlines that were moved or dismissed after they had already passed. Late work cannot be hidden by rescheduling it.

**Before this system,** no follow-up deadlines were recorded. Past on-time performance is therefore **not available**. It is not 0%. The screen shows "Not yet measurable" until real follow-ups are recorded.

- [ ] Approve both definitions

## 7. Clinical history is kept permanently

- Every decision, owner change, next action, deadline change, outcome and dentist review is saved with **who** did it and **when** (Kampala time).
- These history entries **cannot be edited or deleted** by any staff account, including administrators. The database itself also blocks changes. Overriding that would take a deliberate, visible action by the database administrator.
- A treatment plan that has history **cannot be deleted**. This protects the clinical record.

- [ ] Approve keeping treatment follow-up history permanently
- [ ] Confirm who may request a correction (corrections are added as new entries; originals stay)

## 8. Plans without a presenting dentist

Only the assigned dentist can clear a historical case for follow-up. **1,331 of the clinic's 2,520 treatment plans have no presenting dentist recorded.** Nothing is allocated automatically. Possible approaches:
- the dentist who last treated each patient;
- sharing the plans among the dentists;
- reviewing each one when the patient next visits;
- leaving them as historical records.

- [ ] Decide how these plans are allocated for clinical review, and by whom: ______________________

## 9. Today's figures (live system, read-only, 30 November 2026, 15:19 Kampala)

| Figure | Count |
|---|---|
| Treatment plans | 2,520 |
| Not completed, cancelled or declined | 1,094 |
| Completed | 1,423 |
| Outstanding follow-ups on the Overview page (46 when first reported) | 55 |
| Flagged "needs review" on the Treatment Pipeline (1,046 when first reported) | 1,427 |
| Plans with no presenting dentist | 1,331 |

The old screens' "outstanding" and "needs review" counts use different rules from the new queues. The new figures start once Priority 1 is released.

## Sign-off

| Role | Name | Decision | Date |
|---|---|---|---|
| Clinical lead | Dr. Steven Mugabe | | |
| Practice management | | | |
