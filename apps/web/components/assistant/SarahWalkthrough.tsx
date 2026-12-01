'use client'

import { useEffect, useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, X } from 'lucide-react'

export type WalkStep = { selector: string; title: string; body: string }

/**
 * Guided walkthrough: highlights interface elements marked
 * data-sarah="…" one at a time, with a short explanation. If an element is
 * not on the page (for example the user lacks access), the step says so
 * instead of pointing at nothing.
 */
export default function SarahWalkthrough({ steps, onDone }: { steps: WalkStep[]; onDone: () => void }) {
  const [i, setI] = useState(0)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const [missing, setMissing] = useState(false)
  const step = steps[i]

  useLayoutEffect(() => {
    let tries = 0
    let timer: ReturnType<typeof setTimeout>
    const find = () => {
      const el = document.querySelector<HTMLElement>(`[data-sarah="${CSS.escape(step.selector)}"]`)
      if (el) {
        el.scrollIntoView({ block: 'center', behavior: 'smooth' })
        setTimeout(() => setRect(el.getBoundingClientRect()), 350)
        setMissing(false)
      } else if (tries++ < 10) timer = setTimeout(find, 250)
      else { setRect(null); setMissing(true) }
    }
    find()
    return () => clearTimeout(timer)
  }, [step.selector])

  useEffect(() => {
    const update = () => {
      const el = document.querySelector<HTMLElement>(`[data-sarah="${CSS.escape(step.selector)}"]`)
      if (el) setRect(el.getBoundingClientRect())
    }
    window.addEventListener('resize', update); window.addEventListener('scroll', update, true)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onDone() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true); window.removeEventListener('keydown', onKey) }
  }, [step.selector, onDone])

  const last = i === steps.length - 1
  const pad = 8
  const tipTop = rect ? Math.min(window.innerHeight - 170, rect.bottom + 14) : window.innerHeight / 2 - 70
  const tipLeft = rect ? Math.max(12, Math.min(window.innerWidth - 332, rect.left)) : window.innerWidth / 2 - 160

  return createPortal(
    <div className="fixed inset-0 z-[10100]" aria-live="polite">
      <div className="absolute inset-0 bg-slate-950/40" onClick={onDone} />
      {rect && (
        <div className="pointer-events-none absolute rounded-2xl ring-4 ring-cyan-300 transition-all duration-300"
          style={{ top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2, boxShadow: '0 0 0 9999px rgba(2,6,23,.45), 0 0 30px rgba(34,211,238,.7)' }} />
      )}
      <div role="dialog" aria-label={step.title} className="absolute w-[320px] rounded-2xl border border-white/15 bg-gradient-to-br from-[#0d1b6e] to-[#1A237E] p-4 text-white shadow-2xl" style={{ top: tipTop, left: tipLeft }}>
        <div className="flex items-start justify-between gap-2">
          <p className="text-[10px] font-bold uppercase tracking-widest text-cyan-200">Sarah · step {i + 1} of {steps.length}</p>
          <button type="button" onClick={onDone} aria-label="Close walkthrough" className="text-white/60 hover:text-white"><X size={14} /></button>
        </div>
        <p className="mt-1 text-sm font-bold">{step.title}</p>
        <p className="mt-0.5 text-[12.5px] text-white/85">{missing ? "I can't see this on the current screen. It may be on another page, or your account may not have access to it." : step.body}</p>
        <div className="mt-3 flex justify-end gap-2">
          {i > 0 && <button type="button" onClick={() => setI(i - 1)} className="rounded-full border border-white/25 px-3 py-1 text-[11px] font-semibold">Back</button>}
          <button type="button" onClick={() => (last ? onDone() : setI(i + 1))} className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1 text-[11px] font-bold text-[#13206b]">{last ? 'Done' : <>Next <ArrowRight size={11} /></>}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
