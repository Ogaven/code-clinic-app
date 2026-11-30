'use client'

import { useEffect, type ReactNode } from 'react'
import Link from 'next/link'
import { AlertTriangle, CheckCircle2, ChevronRight, Info, X, XCircle, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Evidence, Readiness } from './types'

export const BRAND_GRADIENT = 'linear-gradient(135deg,#1A237E,#29ABE2)'

export async function piFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api-proxy${path}`, {
    ...init,
    cache: 'no-store',
    headers: { Authorization: `Bearer ${localStorage.getItem('cc_token') ?? ''}`, 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw Object.assign(new Error((body as { error?: string }).error || `Request failed (${response.status})`), { status: response.status, body })
  return body as T
}

export const ugx = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `UGX ${Math.round(n).toLocaleString()}`)
export const compactUgx = (n: number) => (Math.abs(n) >= 1_000_000_000 ? `${(n / 1_000_000_000).toFixed(2)}B` : Math.abs(n) >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : Math.abs(n) >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)))
export const hours = (minutes: number) => `${(minutes / 60).toFixed(minutes >= 600 ? 0 : 1)} h`
export const percent = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v.toFixed(v >= 10 ? 0 : 1)}%`)

export function Panel({ title, icon: Icon, actions, children, className, id }: { title?: string; icon?: LucideIcon; actions?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return (
    <section id={id} className={cn('min-w-0 rounded-2xl border border-gray-100 bg-white p-4 shadow-sm dark:border-white/10 dark:bg-white/5', className)}>
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          {title && (
            <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-800 dark:text-white">
              {Icon && <Icon size={15} className="text-cyan-600 dark:text-cyan-400" aria-hidden />}
              {title}
            </h2>
          )}
          {actions}
        </div>
      )}
      {children}
    </section>
  )
}

export function Kpi({ label, value, sub, icon: Icon, tone = 'default', progress, onClick }: {
  label: string; value: string; sub?: string; icon: LucideIcon; tone?: 'default' | 'good' | 'warn' | 'bad'
  progress?: number | null; onClick?: () => void
}) {
  const toneClass = { default: 'text-cyan-600 bg-cyan-50 dark:bg-cyan-500/10 dark:text-cyan-300', good: 'text-emerald-600 bg-emerald-50 dark:bg-emerald-500/10 dark:text-emerald-300', warn: 'text-amber-600 bg-amber-50 dark:bg-amber-500/10 dark:text-amber-300', bad: 'text-rose-600 bg-rose-50 dark:bg-rose-500/10 dark:text-rose-300' }[tone]
  const body = (
    <>
      <div className="flex items-start justify-between gap-2">
        <p className="text-[11px] font-medium uppercase tracking-wide text-gray-500 dark:text-white/50">{label}</p>
        <span className={cn('rounded-lg p-1.5', toneClass)}><Icon size={14} aria-hidden /></span>
      </div>
      <p className="mt-1 text-xl font-bold tabular-nums text-gray-900 dark:text-white">{value}</p>
      {progress !== undefined && progress !== null && <Progress value={progress} className="mt-2" tone={tone} />}
      {sub && <p className="mt-1 truncate text-[11px] text-gray-500 dark:text-white/50" title={sub}>{sub}</p>}
    </>
  )
  const cls = 'min-w-0 rounded-2xl border border-gray-100 bg-white p-3.5 text-left shadow-sm dark:border-white/10 dark:bg-white/5'
  return onClick
    ? <button type="button" onClick={onClick} className={cn(cls, 'transition hover:-translate-y-0.5 hover:border-cyan-200 hover:shadow-md')}>{body}</button>
    : <div className={cls}>{body}</div>
}

export function Progress({ value, className, tone = 'default', label }: { value: number; className?: string; tone?: 'default' | 'good' | 'warn' | 'bad'; label?: string }) {
  const clamped = Math.max(0, Math.min(100, value))
  const bar = { default: 'bg-gradient-to-r from-[#1A237E] to-[#29ABE2]', good: 'bg-emerald-500', warn: 'bg-amber-500', bad: 'bg-rose-500' }[tone]
  return (
    <div className={cn('h-1.5 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-white/10', className)} role="progressbar" aria-valuenow={Math.round(clamped)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <div className={cn('h-full rounded-full transition-all', bar)} style={{ width: `${clamped}%` }} />
    </div>
  )
}

export function Pill({ children, tone = 'default' }: { children: ReactNode; tone?: 'default' | 'good' | 'warn' | 'bad' | 'muted' }) {
  const cls = {
    default: 'bg-cyan-50 text-cyan-700 dark:bg-cyan-500/10 dark:text-cyan-300',
    good: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300',
    warn: 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300',
    bad: 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300',
    muted: 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-white/60',
  }[tone]
  return <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold', cls)}>{children}</span>
}

export function SeverityIcon({ severity }: { severity: 'info' | 'warning' | 'critical' }) {
  if (severity === 'critical') return <XCircle size={16} className="shrink-0 text-rose-500" aria-label="Critical" />
  if (severity === 'warning') return <AlertTriangle size={16} className="shrink-0 text-amber-500" aria-label="Warning" />
  return <Info size={16} className="shrink-0 text-cyan-500" aria-label="Information" />
}

export function Drawer({ open, title, subtitle, onClose, children }: { open: boolean; title: string; subtitle?: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={title}>
      <button type="button" aria-label="Close" className="absolute inset-0 bg-slate-900/40 backdrop-blur-[1px]" onClick={onClose} />
      <div className="relative flex h-full w-full max-w-xl flex-col bg-white shadow-2xl dark:bg-slate-900">
        <div className="flex items-start justify-between gap-3 border-b border-gray-100 p-4 dark:border-white/10">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-gray-900 dark:text-white">{title}</h3>
            {subtitle && <p className="mt-0.5 text-xs text-gray-500 dark:text-white/50">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10" aria-label="Close panel"><X size={16} /></button>
        </div>
        <div className="flex-1 overflow-y-auto p-4">{children}</div>
      </div>
    </div>
  )
}

export function EvidenceList({ items, total }: { items: Evidence[]; total?: number }) {
  if (!items.length) return <p className="text-xs text-gray-500">No supporting records in this period.</p>
  return (
    <div>
      <ul className="divide-y divide-gray-100 rounded-xl border border-gray-100 dark:divide-white/10 dark:border-white/10">
        {items.map(item => (
          <li key={`${item.kind}-${item.id}-${item.label}`}>
            <Link href={item.href} className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-gray-700 hover:bg-cyan-50/60 dark:text-white/80 dark:hover:bg-white/5">
              <span className="min-w-0 truncate">{item.label}</span>
              <ChevronRight size={14} className="shrink-0 text-gray-400" aria-hidden />
            </Link>
          </li>
        ))}
      </ul>
      {total !== undefined && total > items.length && <p className="mt-2 text-[11px] text-gray-500">Showing {items.length} of {total} records.</p>}
    </div>
  )
}

export function ReadinessNotice({ readiness, what }: { readiness: Readiness; what: string }) {
  return (
    <div className="rounded-xl border border-dashed border-amber-300 bg-amber-50/60 p-3 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/5 dark:text-amber-200">
      <p className="font-semibold">Not enough reliable history to forecast {what} yet</p>
      <ul className="mt-2 space-y-1">
        {readiness.requirements.map(r => (
          <li key={r.label} className="flex items-center gap-2">
            {r.met ? <CheckCircle2 size={13} className="text-emerald-600" aria-hidden /> : <XCircle size={13} className="text-amber-600" aria-hidden />}
            <span>{r.label}: {r.have.toLocaleString()} of {r.need.toLocaleString()} needed</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('animate-pulse rounded-2xl bg-gray-100 dark:bg-white/5', className)} />
}

export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200" role="alert">
      <span>{message}</span>
      {onRetry && <button type="button" onClick={onRetry} className="rounded-lg bg-white px-2.5 py-1 font-semibold text-rose-700 shadow-sm dark:bg-white/10 dark:text-rose-200">Retry</button>}
    </div>
  )
}
