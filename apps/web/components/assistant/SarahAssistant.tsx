'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Image from 'next/image'
import { usePathname, useRouter } from 'next/navigation'
import {
  ArrowRight, BookOpen, Check, CheckCircle2, Lightbulb, Loader2, Mic, MicOff, Minimize2, Maximize2, RotateCcw, Send, ShieldCheck,
  Sparkles, TrendingUp, X, type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import type { SarahOpenDetail } from '@/lib/notifications'
import SarahWalkthrough, { type WalkStep } from './SarahWalkthrough'

/**
 * Sarah, the one floating staff assistant used by every staff layout.
 * She knows the page, section, period and filters the user is looking at,
 * opens with a notification's context from "Ask Sarah", answers from
 * verified records and the software guide, and never changes anything
 * without the user confirming a card first.
 */
type SectionKind = 'fact' | 'forecast' | 'recommendation' | 'guide' | 'note'
type Reply = {
  content: string
  sections?: Array<{ kind: SectionKind; title?: string; lines: string[] }>
  figures?: Array<{ label: string; value: string }>
  links?: Array<{ label: string; href: string }>
  walkthrough?: WalkStep[]
  proposals?: Array<{ token: string; title: string; summary: string; confirmLabel: string }>
  suggestions?: string[]
  basis?: 'CLINIC_RECORDS' | 'SOFTWARE_GUIDE' | 'AI_FROM_AGGREGATES' | 'AI_ASSISTED' | 'NONE'
  checkedAt?: string
  clientActions?: Array<{ type: string; route?: string; element_id?: string; label?: string }>
}
type Msg = { id: string; from: 'sarah' | 'user'; text: string; time: string; reply?: Reply; proposalState?: Record<string, 'done' | 'cancelled' | 'error' | 'busy'>; proposalNote?: Record<string, string> }

const KIND: Record<SectionKind, { label: string; icon: LucideIcon; cls: string }> = {
  fact: { label: 'Verified from clinic records', icon: ShieldCheck, cls: 'text-emerald-200 bg-emerald-400/15' },
  forecast: { label: 'Forecast', icon: TrendingUp, cls: 'text-amber-200 bg-amber-400/15' },
  recommendation: { label: 'Recommendation', icon: Lightbulb, cls: 'text-fuchsia-200 bg-fuchsia-400/15' },
  guide: { label: 'How to', icon: BookOpen, cls: 'text-cyan-200 bg-cyan-400/15' },
  note: { label: '', icon: Sparkles, cls: '' },
}
const BASIS: Record<string, string> = {
  CLINIC_RECORDS: 'From clinic records',
  SOFTWARE_GUIDE: 'Code Clinic software guide',
  AI_FROM_AGGREGATES: 'AI explanation of aggregate figures',
  AI_ASSISTED: 'AI-assisted answer',
}

const nowTime = () => new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Kampala' })
const uid = () => Math.random().toString(36).slice(2)
const token = () => localStorage.getItem('cc_token') ?? ''

function pageContext(pathname: string, notificationId?: string) {
  const params = new URLSearchParams(window.location.search)
  const filters: Record<string, string> = {}
  params.forEach((v, k) => { if (k !== 'period' && Object.keys(filters).length < 6 && v.length <= 100) filters[k] = v })
  return {
    path: pathname,
    section: window.location.hash.slice(1) || undefined,
    period: params.get('period') ?? undefined,
    filters,
    title: document.title?.slice(0, 120),
    ...(notificationId ? { notificationId } : {}),
  }
}

export default function SarahAssistant() {
  const router = useRouter()
  const pathname = usePathname()
  const [open, setOpen] = useState(false)
  const [minimised, setMin] = useState(false)
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [history, setHistory] = useState<Array<{ role: 'user' | 'assistant'; content: string }>>([])
  const [input, setInput] = useState('')
  const [typing, setTyping] = useState(false)
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [pageLabel, setPageLabel] = useState('')
  const [notification, setNotification] = useState<{ id: string; title?: string } | null>(null)
  const [walk, setWalk] = useState<WalkStep[] | null>(null)
  const [recording, setRec] = useState(false)
  const recRef = useRef<any>(null)
  const messagesEl = useRef<HTMLDivElement>(null)
  // Drag (desktop)
  const [pos, setPos] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const moved = useRef(false)
  const dragStart = useRef({ mx: 0, my: 0, bx: 0, by: 0 })

  const [isDesktop, setIsDesktop] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1280px)')
    const apply = () => setIsDesktop(mq.matches)
    apply(); mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [])

  useEffect(() => { messagesEl.current?.scrollTo({ top: messagesEl.current.scrollHeight, behavior: 'smooth' }) }, [msgs, typing])

  // Page-aware greeting and suggestions (no AI; free).
  const loadContext = useCallback(async () => {
    try {
      const ctx = pageContext(pathname)
      const q = new URLSearchParams({ path: ctx.path, ...(ctx.section ? { section: ctx.section } : {}), ...(ctx.period ? { period: ctx.period } : {}) })
      const r = await fetch(`/api-proxy/assistant/context?${q}`, { headers: { Authorization: `Bearer ${token()}` } })
      if (!r.ok) return
      const d = await r.json() as { page: string; suggestions: string[]; greeting: string }
      setPageLabel(d.page); setSuggestions(d.suggestions)
      setMsgs(m => (m.length ? m : [{ id: uid(), from: 'sarah', text: d.greeting, time: nowTime() }]))
    } catch { /* offline: keep previous */ }
  }, [pathname])
  useEffect(() => { if (open) void loadContext() }, [open, loadContext])
  useEffect(() => {
    const onHash = () => { if (open) void loadContext() }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [open, loadContext])

  const send = useCallback(async (text: string, opts: { notificationId?: string; explain?: boolean } = {}) => {
    const msg = text.trim()
    if (!msg || typing) return
    const userMsg: Msg = { id: uid(), from: 'user', text: msg, time: nowTime() }
    setMsgs(m => [...m, userMsg])
    setInput('')
    setTyping(true)
    const nextHistory = [...history, { role: 'user' as const, content: msg }]
    setHistory(nextHistory)
    const notificationId = opts.notificationId ?? notification?.id
    try {
      const res = await fetch('/api-proxy/assistant/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: nextHistory, context: { ...pageContext(pathname, notificationId), ...(opts.explain ? { intent: 'explain-notification' } : {}) } }),
      })
      const data = await res.json() as Reply & { error?: string }
      const reply: Reply = res.ok ? data : { content: data.content || data.error || 'Sorry, something went wrong.' }
      setHistory(h => [...h, { role: 'assistant', content: reply.content.slice(0, 2000) }])
      setMsgs(m => [...m, { id: uid(), from: 'sarah', text: reply.content, time: nowTime(), reply }])
      if (reply.suggestions?.length) setSuggestions(reply.suggestions)
      for (const a of reply.clientActions ?? []) {
        if (a.type === 'open_page' && a.route) router.push(a.route)
        if (a.type === 'highlight_element' && a.element_id) setWalk([{ selector: a.element_id, title: a.label || 'Here', body: '' }])
      }
    } catch {
      setMsgs(m => [...m, { id: uid(), from: 'sarah', text: "Sorry, I couldn't connect right now. Please try again.", time: nowTime() }])
    } finally {
      setTyping(false)
    }
  }, [history, notification, pathname, router, typing])

  // "Ask Sarah" from a notification (or anywhere else in the app).
  useEffect(() => {
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<SarahOpenDetail>).detail ?? {}
      setOpen(true); setMin(false)
      if (d.notificationId) {
        setNotification({ id: d.notificationId, title: d.title })
        setTimeout(() => void send(d.title ? `Explain this notification: "${d.title}"` : 'Explain this notification', { notificationId: d.notificationId, explain: true }), 50)
      } else if (d.prompt) {
        setTimeout(() => void send(d.prompt!), 50)
      }
    }
    window.addEventListener('sarah:open', onOpen)
    return () => window.removeEventListener('sarah:open', onOpen)
  }, [send])

  async function confirm(msgId: string, tokenValue: string) {
    setMsgs(m => m.map(x => (x.id === msgId ? { ...x, proposalState: { ...x.proposalState, [tokenValue]: 'busy' } } : x)))
    try {
      const r = await fetch('/api-proxy/assistant/actions/confirm', { method: 'POST', headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tokenValue }) })
      const d = await r.json().catch(() => ({})) as { message?: string; error?: string; href?: string }
      setMsgs(m => m.map(x => (x.id === msgId ? { ...x, proposalState: { ...x.proposalState, [tokenValue]: r.ok ? 'done' : 'error' }, proposalNote: { ...x.proposalNote, [tokenValue]: (r.ok ? d.message : d.error) || '' } } : x)))
    } catch {
      setMsgs(m => m.map(x => (x.id === msgId ? { ...x, proposalState: { ...x.proposalState, [tokenValue]: 'error' }, proposalNote: { ...x.proposalNote, [tokenValue]: 'Could not reach the server.' } } : x)))
    }
  }
  const cancel = (msgId: string, t: string) => setMsgs(m => m.map(x => (x.id === msgId ? { ...x, proposalState: { ...x.proposalState, [t]: 'cancelled' } } : x)))

  function startWalkthrough(steps: WalkStep[], href?: string) {
    const target = href?.split('#')[0].split('?')[0]
    if (href && target && target !== pathname) {
      router.push(href)
      setTimeout(() => setWalk(steps), 1200)
    } else {
      if (href && href.includes('#')) window.location.hash = href.split('#')[1]
      setTimeout(() => setWalk(steps), 250)
    }
    if (window.innerWidth < 1280) setOpen(false)
  }

  function newTopic() {
    setNotification(null); setHistory([])
    setMsgs([{ id: uid(), from: 'sarah', text: 'Sure, what would you like to look at?', time: nowTime() }])
  }

  function toggleRecording() {
    if (recording) { recRef.current?.stop(); setRec(false); return }
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    if (!SR) return
    const r = new SR()
    r.lang = 'en-GB'; r.interimResults = false
    r.onresult = (e: any) => void send(e.results[0][0].transcript)
    r.onend = () => setRec(false); r.onerror = () => setRec(false)
    recRef.current = r; r.start(); setRec(true)
  }

  // ── Drag (desktop bubble) ──
  function onMouseDown(e: React.MouseEvent) {
    if ((e.target as HTMLElement).closest('button, input, textarea, a, [data-no-drag]')) return
    e.preventDefault(); setDragging(true); moved.current = false
    dragStart.current = { mx: e.clientX, my: e.clientY, bx: pos.x, by: pos.y }
  }
  useEffect(() => {
    if (!dragging) return
    const move = (e: MouseEvent) => {
      const dx = e.clientX - dragStart.current.mx, dy = e.clientY - dragStart.current.my
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved.current = true
      setPos({ x: Math.min(0, dragStart.current.bx + dx), y: Math.min(0, dragStart.current.by + dy) })
    }
    const up = () => setDragging(false)
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up)
    return () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up) }
  }, [dragging])

  const panel = (mobile: boolean) => (
    <div
      className={cn('flex flex-col overflow-hidden text-white shadow-2xl',
        mobile ? 'fixed inset-x-0 bottom-0 top-[calc(56px+env(safe-area-inset-top))] z-[10050] rounded-t-3xl xl:hidden' : 'mb-4 hidden h-[min(620px,calc(100vh-140px))] w-[400px] rounded-3xl xl:flex')}
      style={{ background: 'linear-gradient(160deg,#0d1b6e 0%,#14237f 45%,#0b2a6b 100%)', border: '1px solid rgba(255,255,255,0.14)', cursor: 'default' }}
      onMouseDown={e => e.stopPropagation()}
      role="dialog" aria-label="Sarah, your Code Clinic assistant"
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-white/10 bg-white/[0.06] px-4 py-3">
        <div className="relative h-9 w-9 overflow-hidden rounded-full border-2 border-white/30"><Image src="/sarah.jpg" alt="" fill sizes="36px" style={{ objectFit: 'cover', objectPosition: 'center top' }} /></div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold">Sarah</p>
          <p className="flex items-center gap-1 truncate text-[10.5px] text-emerald-300"><span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />{pageLabel ? `Helping with ${pageLabel}` : 'Staff assistant'}</p>
        </div>
        <button type="button" onClick={newTopic} className="grid h-8 w-8 place-items-center rounded-lg hover:bg-white/10" aria-label="New topic" title="New topic"><RotateCcw size={14} className="text-white/70" /></button>
        {!mobile && <button type="button" onClick={() => setMin(true)} className="grid h-8 w-8 place-items-center rounded-lg hover:bg-white/10" aria-label="Minimise"><Minimize2 size={14} className="text-white/70" /></button>}
        <button type="button" onClick={() => setOpen(false)} className="grid h-8 w-8 place-items-center rounded-lg hover:bg-white/10" aria-label="Close"><X size={15} className="text-white/80" /></button>
      </div>
      {notification && (
        <div className="flex items-center gap-2 border-b border-white/10 bg-cyan-400/10 px-4 py-1.5 text-[11px] text-cyan-100">
          <Sparkles size={12} /> <span className="min-w-0 flex-1 truncate">About: {notification.title ?? 'notification'}</span>
          <button type="button" onClick={() => setNotification(null)} className="text-white/60 hover:text-white" aria-label="Stop discussing this notification"><X size={12} /></button>
        </div>
      )}

      <div ref={messagesEl} className="flex-1 space-y-3 overflow-y-auto px-4 py-4" aria-live="polite">
        {msgs.map(m => (
          <div key={m.id} className={cn('flex', m.from === 'user' ? 'justify-end' : 'items-start gap-2')}>
            {m.from === 'sarah' && <div className="h-7 w-7 shrink-0 overflow-hidden rounded-full border border-white/20"><Image src="/sarah.jpg" alt="" width={28} height={28} style={{ objectFit: 'cover', objectPosition: 'center top' }} /></div>}
            <div className={cn(m.from === 'user' ? 'max-w-[82%]' : 'min-w-0 max-w-[88%] flex-1')}>
              {m.from === 'user' || !m.reply?.sections?.length ? (
                <div className={cn('whitespace-pre-line px-3.5 py-2.5 text-[13px] leading-relaxed', m.from === 'user' ? 'rounded-2xl rounded-tr-sm bg-gradient-to-br from-[#29ABE2] to-[#1A237E]' : 'rounded-2xl rounded-tl-sm bg-white/[0.12]')}>{m.text}</div>
              ) : (
                <ReplyView msg={m} onLink={href => { router.push(href); if (window.innerWidth < 1280) setOpen(false) }} onConfirm={t => void confirm(m.id, t)} onCancel={t => cancel(m.id, t)} onWalk={startWalkthrough} />
              )}
              <p className="mt-1 px-1 text-[9px] text-blue-200/50">{m.time}</p>
            </div>
          </div>
        ))}
        {typing && (
          <div className="flex items-center gap-2 pl-9"><span className="flex gap-1 rounded-2xl bg-white/[0.12] px-4 py-3">{[0, 1, 2].map(i => <span key={i} className="h-1.5 w-1.5 animate-bounce rounded-full bg-blue-200" style={{ animationDelay: `${i * 0.15}s` }} />)}</span></div>
        )}
      </div>

      {suggestions.length > 0 && (
        <div className="flex shrink-0 gap-1.5 overflow-x-auto px-4 pb-2 [scrollbar-width:none]">
          {suggestions.slice(0, 4).map(q => (
            <button key={q} type="button" onClick={() => void send(q)} className="shrink-0 rounded-full border border-white/15 bg-white/10 px-2.5 py-1.5 text-[11px] font-medium text-white/85 transition hover:bg-white/20">{q}</button>
          ))}
        </div>
      )}
      <form className="flex shrink-0 items-center gap-2 border-t border-white/10 px-4 py-3" style={{ paddingBottom: mobile ? 'max(12px, env(safe-area-inset-bottom))' : undefined }} onSubmit={e => { e.preventDefault(); void send(input) }}>
        <input value={input} onChange={e => setInput(e.target.value)} placeholder={recording ? 'Listening…' : 'Ask Sarah anything…'} aria-label="Message Sarah"
          className="min-w-0 flex-1 rounded-xl border border-white/15 bg-white/[0.08] px-3.5 py-2.5 text-[13px] text-white outline-none placeholder:text-blue-200/50 focus:border-cyan-300/60" />
        <button type="button" onClick={toggleRecording} aria-label="Voice input" className={cn('grid h-10 w-10 shrink-0 place-items-center rounded-xl border', recording ? 'border-pink-400/50 bg-pink-500/30' : 'border-white/15 bg-white/10')}>{recording ? <MicOff size={15} className="text-pink-300" /> : <Mic size={15} className="text-white/75" />}</button>
        <button type="submit" aria-label="Send" disabled={!input.trim() || typing} className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-[#29ABE2] to-[#1A237E] disabled:opacity-50"><Send size={15} /></button>
      </form>
    </div>
  )

  return (
    <>
      {walk && <SarahWalkthrough steps={walk} onDone={() => setWalk(null)} />}
      {open && !minimised && !isDesktop && panel(true)}
      <div className="fixed bottom-[calc(88px+env(safe-area-inset-bottom))] right-6 z-[9999] flex flex-col items-end xl:bottom-6" style={{ transform: `translate(${pos.x}px, ${pos.y}px)`, transition: dragging ? 'none' : 'transform .2s' }} onMouseDown={onMouseDown}>
        {open && !minimised && isDesktop && panel(false)}
        {open && minimised && (
          <button type="button" onClick={() => setMin(false)} className="mb-4 hidden items-center gap-3 rounded-2xl border border-white/15 bg-gradient-to-br from-[#0d1b6e] to-[#1A237E] px-4 py-2.5 text-xs font-semibold text-white shadow-xl xl:flex">
            <span className="relative h-7 w-7 overflow-hidden rounded-full border border-white/30"><Image src="/sarah.jpg" alt="" fill sizes="28px" style={{ objectFit: 'cover', objectPosition: 'center top' }} /></span>
            Sarah <Maximize2 size={12} className="text-white/50" />
          </button>
        )}
        <button type="button" onClick={() => { if (!moved.current) setOpen(o => !o) }} aria-label={open ? 'Close Sarah' : 'Open Sarah, your assistant'}
          className={cn('relative block h-16 w-16 select-none', !open && !dragging && 'animate-float', open && !minimised && 'hidden xl:block')}>
          <span className="pointer-events-none absolute -inset-2 animate-pulse rounded-full opacity-70" style={{ background: 'radial-gradient(circle,rgba(41,171,226,0.55),transparent)' }} />
          <span className="relative block h-16 w-16 overflow-hidden rounded-full border-[3px] border-white/35 shadow-[0_8px_32px_rgba(0,0,0,0.35)]"><Image src="/sarah.jpg" alt="" fill sizes="64px" style={{ objectFit: 'cover', objectPosition: 'center top' }} /></span>
          <span className="absolute bottom-0.5 right-0.5 h-3.5 w-3.5 rounded-full border-[2.5px] border-white bg-emerald-400" />
        </button>
      </div>
    </>
  )
}

function ReplyView({ msg, onLink, onConfirm, onCancel, onWalk }: {
  msg: Msg
  onLink: (href: string) => void
  onConfirm: (token: string) => void
  onCancel: (token: string) => void
  onWalk: (steps: WalkStep[], href?: string) => void
}) {
  const r = msg.reply!
  return (
    <div className="space-y-2 rounded-2xl rounded-tl-sm bg-white/[0.10] p-3 text-[12.5px] leading-relaxed">
      {r.sections!.map((s, i) => {
        const k = KIND[s.kind]
        return (
          <div key={i}>
            {(s.title || k.label) && (
              <p className="mb-1 flex flex-wrap items-center gap-1.5">
                {k.label && <span className={cn('inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9.5px] font-bold uppercase tracking-wide', k.cls)}><k.icon size={10} />{k.label}</span>}
                {s.title && <span className="text-[11.5px] font-bold text-white">{s.title}</span>}
              </p>
            )}
            <div className="space-y-1 text-white/90">{s.lines.map((l, j) => <p key={j} className={cn(/^(•|\d+\.)/.test(l) && 'pl-1')}>{l}</p>)}</div>
          </div>
        )
      })}
      {r.figures && r.figures.length > 0 && (
        <div className="grid grid-cols-2 gap-1.5 pt-1">
          {r.figures.slice(0, 4).map(f => (
            <div key={f.label} className="rounded-xl bg-white/[0.08] px-2.5 py-1.5"><p className="text-[9.5px] uppercase tracking-wide text-white/55">{f.label}</p><p className="text-[12.5px] font-bold tabular-nums">{f.value}</p></div>
          ))}
        </div>
      )}
      {r.proposals?.map(p => {
        const state = msg.proposalState?.[p.token]
        return (
          <div key={p.token} className="rounded-xl border border-fuchsia-300/30 bg-fuchsia-400/10 p-2.5">
            <p className="text-[11.5px] font-bold">{p.title}</p>
            <p className="mt-0.5 text-[11.5px] text-white/80">{p.summary}</p>
            {state === 'done' || state === 'error' ? (
              <p className={cn('mt-1.5 flex items-center gap-1 text-[11px] font-semibold', state === 'done' ? 'text-emerald-300' : 'text-rose-300')}>{state === 'done' ? <CheckCircle2 size={12} /> : <X size={12} />}{msg.proposalNote?.[p.token] || (state === 'done' ? 'Done' : 'Not completed')}</p>
            ) : state === 'cancelled' ? (
              <p className="mt-1.5 text-[11px] text-white/60">Cancelled. Nothing was changed.</p>
            ) : (
              <div className="mt-2 flex gap-2">
                <button type="button" disabled={state === 'busy'} onClick={() => onConfirm(p.token)} className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1 text-[11px] font-bold text-[#13206b] disabled:opacity-60">{state === 'busy' ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />}{p.confirmLabel}</button>
                <button type="button" onClick={() => onCancel(p.token)} className="rounded-full border border-white/25 px-3 py-1 text-[11px] font-semibold text-white/85">Cancel</button>
              </div>
            )}
          </div>
        )
      })}
      {(r.links?.length || r.walkthrough?.length) ? (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {r.walkthrough && r.walkthrough.length > 0 && (
            <button type="button" onClick={() => onWalk(r.walkthrough!, r.links?.[0]?.href)} className="inline-flex items-center gap-1 rounded-full bg-gradient-to-r from-cyan-300 to-sky-200 px-2.5 py-1 text-[11px] font-bold text-[#0b1a4f]"><Sparkles size={11} />Show me</button>
          )}
          {r.links?.map(l => (
            <button key={l.href + l.label} type="button" onClick={() => onLink(l.href)} className="inline-flex items-center gap-1 rounded-full border border-white/20 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/20">{l.label}<ArrowRight size={11} /></button>
          ))}
        </div>
      ) : null}
      {r.basis && BASIS[r.basis] && (
        <p className="border-t border-white/10 pt-1.5 text-[9.5px] text-white/45">{BASIS[r.basis]}{r.checkedAt ? ` · checked ${new Date(r.checkedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Kampala' })}` : ''}</p>
      )}
    </div>
  )
}
