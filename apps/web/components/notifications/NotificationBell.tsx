'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Bell, BellOff, CheckCheck, ChevronLeft, Settings2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { CATEGORY_META, type Category } from '@/lib/notifications'
import NotificationCard from './NotificationCard'
import NotificationSettings from './NotificationSettings'
import { useNotificationFeed } from './useNotificationFeed'

/**
 * The notification centre, opened from the existing bell in every staff
 * layout. One component for admin, reception and dentists: categories,
 * filters, unread indicators, mark read / mark all read, settings, and
 * View details / Ask Sarah on each notification.
 */
export function CategoryChips({ categories, unreadBy, value, onChange, className }: {
  categories: Array<{ key: Category; label: string }>
  unreadBy: Partial<Record<Category, number>>
  value: 'ALL' | Category
  onChange: (c: 'ALL' | Category) => void
  className?: string
}) {
  return (
    <div className={cn('flex gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none]', className)} role="tablist" aria-label="Notification categories">
      {[{ key: 'ALL' as const, label: 'All' }, ...categories].map(c => {
        const active = value === c.key
        const n = c.key === 'ALL' ? 0 : unreadBy[c.key] ?? 0
        const Icon = c.key === 'ALL' ? Bell : CATEGORY_META[c.key].icon
        return (
          <button key={c.key} type="button" role="tab" aria-selected={active} onClick={() => onChange(c.key)}
            className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition',
              active ? 'border-transparent bg-[#1A237E] text-white shadow-sm dark:bg-cyan-400 dark:text-[#06122b]' : 'border-gray-200 bg-white text-gray-600 hover:border-cyan-300 dark:border-white/10 dark:bg-white/5 dark:text-slate-300')}>
            <Icon size={12} aria-hidden />{c.key === 'ALL' ? 'All' : CATEGORY_META[c.key].short}
            {n > 0 && <span className={cn('rounded-full px-1.5 text-[9.5px] font-bold', active ? 'bg-white/25' : 'bg-cyan-100 text-cyan-800 dark:bg-cyan-400/20 dark:text-cyan-100')}>{n}</span>}
          </button>
        )
      })}
    </div>
  )
}

export default function NotificationBell({ historyHref, buttonClassName, role }: { historyHref: string; buttonClassName: string; role?: string }) {
  const [open, setOpen] = useState(false)
  const [settings, setSettings] = useState(false)
  const pathname = usePathname()
  const f = useNotificationFeed({ limit: 20 })
  const panelRef = useRef<HTMLDivElement>(null)
  const isAdmin = role === 'ADMIN'

  useEffect(() => { setOpen(false) }, [pathname])
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    window.addEventListener('keydown', onKey)
    setTimeout(() => panelRef.current?.focus(), 30)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  const unread = f.feed?.unread ?? 0
  const items = f.feed?.notifications ?? []

  return (
    <>
      <button type="button" data-sarah="notification-bell" className={buttonClassName} aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`} aria-expanded={open}
        onClick={() => { setOpen(o => !o); setSettings(false); if (!open) void f.reload() }}>
        <Bell size={18} />
        {unread > 0 && <span className="absolute -right-1 -top-1 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-gradient-to-br from-rose-500 to-red-600 px-1 text-[9px] font-bold text-white shadow ring-2 ring-white dark:ring-[#08162f]">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="fixed inset-0 z-[120]" onMouseDown={() => setOpen(false)}>
          <div ref={panelRef} tabIndex={-1} role="dialog" aria-label="Notification centre" onMouseDown={e => e.stopPropagation()}
            className="fixed inset-x-2 bottom-2 top-[64px] flex flex-col overflow-hidden rounded-3xl border border-gray-200/80 bg-white/95 shadow-[0_30px_80px_-20px_rgba(15,23,42,.45)] outline-none backdrop-blur-xl dark:border-white/10 dark:bg-[#0b1934]/95 sm:inset-x-auto sm:bottom-auto sm:right-4 sm:top-[70px] sm:max-h-[min(720px,calc(100vh-90px))] sm:w-[440px]">
            <header className="flex items-center gap-2 border-b border-gray-100 px-4 py-3 dark:border-white/10">
              {settings && <button type="button" onClick={() => setSettings(false)} className="grid h-8 w-8 place-items-center rounded-full hover:bg-gray-100 dark:hover:bg-white/10" aria-label="Back to notifications"><ChevronLeft size={16} /></button>}
              <div className="min-w-0 flex-1">
                <h2 className="text-[15px] font-extrabold tracking-tight text-gray-900 dark:text-white">{settings ? 'Notification settings' : 'Notifications'}</h2>
                {!settings && <p className="text-[11px] text-gray-500 dark:text-slate-400">{unread ? `${unread} unread` : 'You are all caught up'}</p>}
              </div>
              {!settings && unread > 0 && (
                <button type="button" onClick={() => void f.markAll()} className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[11px] font-semibold text-cyan-700 hover:bg-cyan-50 dark:text-cyan-300 dark:hover:bg-white/10">
                  <CheckCheck size={13} aria-hidden />{f.category === 'ALL' ? 'Mark all read' : 'Mark these read'}
                </button>
              )}
              {!settings && <button type="button" data-sarah="notification-settings" onClick={() => setSettings(true)} className="grid h-8 w-8 place-items-center rounded-full text-gray-500 hover:bg-gray-100 dark:text-slate-300 dark:hover:bg-white/10" aria-label="Notification settings"><Settings2 size={16} /></button>}
              <button type="button" onClick={() => setOpen(false)} className="grid h-8 w-8 place-items-center rounded-full text-gray-500 hover:bg-gray-100 dark:text-slate-300 dark:hover:bg-white/10" aria-label="Close"><X size={16} /></button>
            </header>
            {settings ? (
              <div className="flex-1 overflow-y-auto"><NotificationSettings isAdmin={isAdmin} /></div>
            ) : (
              <>
                <div className="border-b border-gray-100 px-4 pb-2 pt-2.5 dark:border-white/10">
                  <CategoryChips categories={f.feed?.categories ?? []} unreadBy={f.feed?.unreadByCategory ?? {}} value={f.category} onChange={f.setCategory} />
                  <label className="mt-1.5 inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-gray-500 dark:text-slate-400">
                    <input type="checkbox" checked={f.unreadOnly} onChange={e => f.setUnreadOnly(e.target.checked)} className="h-3.5 w-3.5 rounded" /> Unread only
                  </label>
                </div>
                <div className="flex-1 divide-y divide-gray-100 overflow-y-auto dark:divide-white/5">
                  {f.error && <p className="px-4 py-6 text-center text-xs text-rose-600">{f.error}</p>}
                  {!f.feed && !f.error && Array.from({ length: 4 }, (_, i) => <div key={i} className="mx-4 my-3 h-16 animate-pulse rounded-2xl bg-gray-100 dark:bg-white/5" />)}
                  {f.feed && items.length === 0 && (
                    <div className="grid place-items-center gap-2 px-6 py-14 text-center">
                      <span className="grid h-12 w-12 place-items-center rounded-2xl bg-gray-100 text-gray-400 dark:bg-white/5"><BellOff size={20} /></span>
                      <p className="text-sm font-semibold text-gray-700 dark:text-slate-200">Nothing here</p>
                      <p className="text-xs text-gray-500 dark:text-slate-400">{f.unreadOnly ? 'No unread notifications in this view.' : 'New briefings and alerts will appear here.'}</p>
                    </div>
                  )}
                  {items.map(item => <NotificationCard key={item.id} item={item} onView={(i, href) => { setOpen(false); f.view(i, href) }} onAskSarah={i => { setOpen(false); f.askSarah(i) }} onMarkRead={f.markRead} />)}
                </div>
                <footer className="flex items-center justify-between border-t border-gray-100 px-4 py-2.5 dark:border-white/10">
                  <span className="text-[10.5px] text-gray-400">Times shown in Kampala time</span>
                  <Link href={historyHref} onClick={() => setOpen(false)} className="text-xs font-bold text-cyan-700 hover:text-cyan-800 dark:text-cyan-300">Notification history →</Link>
                </footer>
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}
