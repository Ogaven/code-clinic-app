'use client'

import { useEffect, useState } from 'react'
import { CheckCircle2, Clock, Eye, Loader2, Send } from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  BRIEFING_LABELS, CATEGORY_META, notificationsApi, type BriefingKind, type Category, type Preferences, type Schedule,
} from '@/lib/notifications'

function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3 py-2">
      <span className="min-w-0">
        <span className="block text-[12.5px] font-semibold text-gray-800 dark:text-slate-100">{label}</span>
        {hint && <span className="block text-[11px] text-gray-500 dark:text-slate-400">{hint}</span>}
      </span>
      <button type="button" role="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)}
        className={cn('relative h-6 w-11 shrink-0 rounded-full transition', checked ? 'bg-gradient-to-r from-[#1A237E] to-[#29ABE2]' : 'bg-gray-200 dark:bg-white/15')}>
        <span className={cn('absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all', checked ? 'left-[22px]' : 'left-0.5')} />
      </button>
    </label>
  )
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** Personal preferences for everyone; the clinic briefing schedule for management. */
export default function NotificationSettings({ isAdmin }: { isAdmin: boolean }) {
  const [prefs, setPrefs] = useState<Preferences | null>(null)
  const [cats, setCats] = useState<Array<{ key: Category; label: string }>>([])
  const [kinds, setKinds] = useState<BriefingKind[]>([])
  const [schedule, setSchedule] = useState<Schedule | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState<{ kind: BriefingKind; text: string } | null>(null)

  useEffect(() => {
    notificationsApi.preferences().then(r => { setPrefs(r.preferences); setCats(r.categories); setKinds(r.briefings) }).catch(e => setError(e.message))
    if (isAdmin) notificationsApi.schedule().then(r => setSchedule(r.schedule)).catch(() => {})
  }, [isAdmin])

  async function savePrefs(next: Preferences) {
    setPrefs(next); setError(null)
    try { await notificationsApi.savePreferences(next); flash('Preferences saved') } catch (e) { setError((e as Error).message) }
  }
  function flash(msg: string) { setSaved(msg); setTimeout(() => setSaved(null), 2200) }

  async function saveSchedule() {
    if (!schedule) return
    if (!window.confirm('Save the clinic briefing schedule? It applies to all management, reception and dentist briefings.')) return
    setBusy(true); setError(null)
    try { const r = await notificationsApi.saveSchedule(schedule); setSchedule(r.schedule); flash('Schedule saved') } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }

  async function showPreview(kind: BriefingKind) {
    setPreview({ kind, text: 'Preparing…' })
    try {
      const r = await notificationsApi.preview(kind)
      const mgmt = r.previews.find(p => p.audience === 'MANAGEMENT')
      setPreview({ kind, text: r.skipped ? `Not sent now: ${r.skipped}.` : mgmt ? `${mgmt.title}\n\n${mgmt.body}` : 'Nothing to send right now.' })
    } catch (e) { setPreview({ kind, text: (e as Error).message }) }
  }
  async function sendToMe(kind: BriefingKind) {
    try { const r = await notificationsApi.sendToMe(kind); flash(r.sent ? 'Sent to your notifications' : r.skipped || 'Nothing to send') } catch (e) { setError((e as Error).message) }
  }

  if (!prefs) return <div className="grid place-items-center py-10 text-xs text-gray-400">{error ?? <Loader2 className="animate-spin" size={18} />}</div>

  const set = (patch: Partial<Schedule>) => setSchedule(s => (s ? { ...s, ...patch } : s))
  const input = 'rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs text-gray-800 dark:border-white/10 dark:bg-white/5 dark:text-white'

  return (
    <div className="space-y-5 px-4 py-3">
      {saved && <p className="flex items-center gap-1.5 rounded-lg bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-700 dark:bg-emerald-400/10 dark:text-emerald-200"><CheckCircle2 size={14} />{saved}</p>}
      {error && <p className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:bg-rose-400/10 dark:text-rose-200">{error}</p>}

      <section>
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">My notifications</h3>
        <div className="mt-1 divide-y divide-gray-100 dark:divide-white/5">
          {cats.map(c => {
            const Icon = CATEGORY_META[c.key].icon
            return (
              <div key={c.key} className="flex items-center gap-2.5">
                <span className={cn('grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-gradient-to-br text-white', CATEGORY_META[c.key].tint)}><Icon size={14} /></span>
                <div className="flex-1"><Toggle label={c.label} checked={!prefs.muted.includes(c.key)} onChange={on => savePrefs({ ...prefs, muted: on ? prefs.muted.filter(m => m !== c.key) : [...prefs.muted, c.key] })} /></div>
              </div>
            )
          })}
        </div>
      </section>

      {kinds.length > 0 && (
        <section>
          <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">Briefings I receive</h3>
          <div className="mt-1 divide-y divide-gray-100 dark:divide-white/5">
            {kinds.map(k => <Toggle key={k} label={BRIEFING_LABELS[k]} checked={prefs.briefings[k]} onChange={on => savePrefs({ ...prefs, briefings: { ...prefs.briefings, [k]: on } })} />)}
          </div>
        </section>
      )}

      <section className="divide-y divide-gray-100 dark:divide-white/5">
        <Toggle label="Phone and desktop alerts" hint="Briefings and important items only. Your in-app history is always kept." checked={prefs.push} onChange={on => savePrefs({ ...prefs, push: on })} />
      </section>

      {isAdmin && schedule && (
        <section className="rounded-2xl border border-gray-100 p-3 dark:border-white/10">
          <h3 className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400"><Clock size={12} /> Clinic briefing schedule (Kampala time)</h3>
          <p className="mt-1 text-[11px] text-gray-500 dark:text-slate-400">Briefings are built from clinic records without AI, skip clinic closures, and are never sent to patients.</p>
          <div className="mt-2 divide-y divide-gray-100 dark:divide-white/5">
            <Toggle label="Scheduled briefings" checked={schedule.enabled} onChange={v => set({ enabled: v })} />
            <Toggle label="Event alerts" hint="Open time, confirmations, overlaps, shortfalls, achievements" checked={schedule.eventsEnabled} onChange={v => set({ eventsEnabled: v })} />
          </div>
          <div className="mt-2 space-y-2">
            {(['morning', 'midday', 'tomorrow', 'endOfDay'] as const).map(k => (
              <div key={k} className="flex flex-wrap items-center gap-2">
                <input type="checkbox" checked={schedule.briefings[k]} onChange={e => set({ briefings: { ...schedule.briefings, [k]: e.target.checked } })} aria-label={`${BRIEFING_LABELS[k]} on`} />
                <span className="w-36 text-xs font-medium text-gray-700 dark:text-slate-200">{BRIEFING_LABELS[k]}</span>
                {k === 'endOfDay' ? (
                  <select className={input} value={schedule.times.endOfDay === 'auto' ? 'auto' : 'time'} onChange={e => set({ times: { ...schedule.times, endOfDay: e.target.value === 'auto' ? 'auto' : '19:00' } })} aria-label="End-of-day timing">
                    <option value="auto">After the last session</option><option value="time">At a set time</option>
                  </select>
                ) : null}
                {(k !== 'endOfDay' || schedule.times.endOfDay !== 'auto') && (
                  <input type="time" className={input} value={schedule.times[k]} onChange={e => set({ times: { ...schedule.times, [k]: e.target.value } })} aria-label={`${BRIEFING_LABELS[k]} time`} />
                )}
                <span className="ml-auto flex gap-1">
                  <button type="button" onClick={() => showPreview(k)} className="inline-flex items-center gap-1 rounded-full border border-gray-200 px-2 py-0.5 text-[10.5px] font-semibold text-gray-600 dark:border-white/10 dark:text-slate-300"><Eye size={11} />Preview</button>
                  <button type="button" onClick={() => sendToMe(k)} className="inline-flex items-center gap-1 rounded-full border border-gray-200 px-2 py-0.5 text-[10.5px] font-semibold text-gray-600 dark:border-white/10 dark:text-slate-300"><Send size={11} />Send me</button>
                </span>
              </div>
            ))}
            <div className="flex flex-wrap items-center gap-2">
              <input type="checkbox" checked={schedule.briefings.weekly} onChange={e => set({ briefings: { ...schedule.briefings, weekly: e.target.checked } })} aria-label="Weekly summary on" />
              <span className="w-36 text-xs font-medium text-gray-700 dark:text-slate-200">Weekly summary</span>
              <select className={input} value={schedule.weekly.weekday} onChange={e => set({ weekly: { ...schedule.weekly, weekday: Number(e.target.value) } })} aria-label="Weekly summary day">{WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select>
              <input type="time" className={input} value={schedule.weekly.time} onChange={e => set({ weekly: { ...schedule.weekly, time: e.target.value } })} aria-label="Weekly summary time" />
              <button type="button" onClick={() => showPreview('weekly')} className="ml-auto inline-flex items-center gap-1 rounded-full border border-gray-200 px-2 py-0.5 text-[10.5px] font-semibold text-gray-600 dark:border-white/10 dark:text-slate-300"><Eye size={11} />Preview</button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input type="checkbox" checked={schedule.briefings.monthly} onChange={e => set({ briefings: { ...schedule.briefings, monthly: e.target.checked } })} aria-label="Monthly summary on" />
              <span className="w-36 text-xs font-medium text-gray-700 dark:text-slate-200">Monthly summary</span>
              <span className="text-xs text-gray-500">Day</span>
              <input type="number" min={1} max={28} className={cn(input, 'w-14')} value={schedule.monthly.day} onChange={e => set({ monthly: { ...schedule.monthly, day: Number(e.target.value) } })} aria-label="Monthly summary day" />
              <input type="time" className={input} value={schedule.monthly.time} onChange={e => set({ monthly: { ...schedule.monthly, time: e.target.value } })} aria-label="Monthly summary time" />
              <button type="button" onClick={() => showPreview('monthly')} className="ml-auto inline-flex items-center gap-1 rounded-full border border-gray-200 px-2 py-0.5 text-[10.5px] font-semibold text-gray-600 dark:border-white/10 dark:text-slate-300"><Eye size={11} />Preview</button>
            </div>
          </div>
          {preview && <pre className="mt-3 max-h-56 overflow-auto whitespace-pre-wrap rounded-xl bg-gray-50 p-3 font-sans text-[11.5px] leading-relaxed text-gray-700 dark:bg-white/5 dark:text-slate-200">{preview.text}</pre>}
          <h4 className="mt-3 text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">Alert thresholds</h4>
          <div className="mt-1 grid grid-cols-2 gap-2 text-[11px] text-gray-600 dark:text-slate-300">
            <label>Open dentist time (min)<input type="number" min={30} step={30} className={cn(input, 'mt-0.5 block w-full')} value={schedule.thresholds.openTimeMinutes} onChange={e => set({ thresholds: { ...schedule.thresholds, openTimeMinutes: Number(e.target.value) } })} /></label>
            <label>Shortfall alert (% below goal)<input type="number" min={5} max={90} className={cn(input, 'mt-0.5 block w-full')} value={schedule.thresholds.shortfallPercent} onChange={e => set({ thresholds: { ...schedule.thresholds, shortfallPercent: Number(e.target.value) } })} /></label>
            <label>Reduced capacity (min)<input type="number" min={30} step={30} className={cn(input, 'mt-0.5 block w-full')} value={schedule.thresholds.absenceMinutes} onChange={e => set({ thresholds: { ...schedule.thresholds, absenceMinutes: Number(e.target.value) } })} /></label>
            <label>Escalate overdue tasks (h)<input type="number" min={4} className={cn(input, 'mt-0.5 block w-full')} value={schedule.thresholds.taskEscalationHours} onChange={e => set({ thresholds: { ...schedule.thresholds, taskEscalationHours: Number(e.target.value) } })} /></label>
            <label>Important rating (≤)<input type="number" min={1} max={3} className={cn(input, 'mt-0.5 block w-full')} value={schedule.thresholds.lowRatingMax} onChange={e => set({ thresholds: { ...schedule.thresholds, lowRatingMax: Number(e.target.value) } })} /></label>
            <label>Repeat cooldown (h)<input type="number" min={1} max={48} className={cn(input, 'mt-0.5 block w-full')} value={schedule.cooldownHours} onChange={e => set({ cooldownHours: Number(e.target.value) })} /></label>
          </div>
          <button type="button" onClick={saveSchedule} disabled={busy} className="mt-3 w-full rounded-xl bg-gradient-to-r from-[#1A237E] to-[#29ABE2] py-2 text-xs font-bold text-white shadow-sm disabled:opacity-60">
            {busy ? 'Saving…' : 'Save schedule'}
          </button>
        </section>
      )}
    </div>
  )
}
