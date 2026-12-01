'use client'

import { useEffect, useState } from 'react'
import { Bell, CheckCheck, Settings2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { CategoryChips } from './NotificationBell'
import NotificationCard from './NotificationCard'
import NotificationSettings from './NotificationSettings'
import { useNotificationFeed } from './useNotificationFeed'

/** Full notification history page (also where mobile bells lead). */
export default function NotificationHistory() {
  const f = useNotificationFeed({ limit: 30, poll: true })
  const [tab, setTab] = useState<'feed' | 'settings'>('feed')
  const [role, setRole] = useState<string | undefined>()
  useEffect(() => {
    try { setRole((JSON.parse(localStorage.getItem('cc_user') || 'null') as { role?: string } | null)?.role) } catch { /* no role */ }
  }, [])
  const items = f.feed?.notifications ?? []

  return (
    <main className="mx-auto max-w-3xl space-y-4 px-3 py-5 sm:px-5">
      <header className="flex flex-wrap items-center gap-3">
        <span className="grid h-11 w-11 place-items-center rounded-2xl bg-gradient-to-br from-[#1A237E] to-[#29ABE2] text-white shadow-md"><Bell size={20} /></span>
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-extrabold tracking-tight text-gray-900 dark:text-white">Notifications</h1>
          <p className="text-xs text-gray-500 dark:text-slate-400">{f.feed ? (f.feed.unread ? `${f.feed.unread} unread` : 'You are all caught up') : 'Loading…'} · Kampala time</p>
        </div>
        <div className="flex w-full gap-1 rounded-full border border-gray-200 bg-white p-1 sm:w-auto dark:border-white/10 dark:bg-white/5">
          {(['feed', 'settings'] as const).map(t => (
            <button key={t} type="button" onClick={() => setTab(t)} className={cn('inline-flex flex-1 items-center justify-center gap-1 rounded-full px-3 py-1.5 text-xs font-semibold sm:flex-none', tab === t ? 'bg-[#1A237E] text-white' : 'text-gray-600 dark:text-slate-300')}>
              {t === 'feed' ? <><Bell size={12} />History</> : <><Settings2 size={12} />Settings</>}
            </button>
          ))}
        </div>
      </header>

      {tab === 'settings' ? (
        <section className="overflow-hidden rounded-3xl border border-gray-100 bg-white shadow-sm dark:border-white/10 dark:bg-white/5"><NotificationSettings isAdmin={role === 'ADMIN'} /></section>
      ) : (
        <section className="overflow-hidden rounded-3xl border border-gray-100 bg-white shadow-sm dark:border-white/10 dark:bg-white/5">
          <div className="flex flex-wrap items-center gap-2 border-b border-gray-100 px-4 py-3 dark:border-white/10">
            <CategoryChips className="w-full min-w-0 sm:w-auto sm:flex-1" categories={f.feed?.categories ?? []} unreadBy={f.feed?.unreadByCategory ?? {}} value={f.category} onChange={f.setCategory} />
            <label className="inline-flex items-center gap-1.5 text-[11px] text-gray-500 dark:text-slate-400"><input type="checkbox" checked={f.unreadOnly} onChange={e => f.setUnreadOnly(e.target.checked)} /> Unread only</label>
            {(f.feed?.unread ?? 0) > 0 && <button type="button" onClick={() => void f.markAll()} className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold text-cyan-700 hover:bg-cyan-50 dark:text-cyan-300 dark:hover:bg-white/10"><CheckCheck size={13} />Mark all read</button>}
          </div>
          <div className="divide-y divide-gray-100 dark:divide-white/5">
            {f.error && <p className="px-4 py-6 text-center text-sm text-rose-600">{f.error}</p>}
            {!f.feed && !f.error && Array.from({ length: 5 }, (_, i) => <div key={i} className="mx-4 my-3 h-20 animate-pulse rounded-2xl bg-gray-100 dark:bg-white/5" />)}
            {f.feed && items.length === 0 && <p className="px-4 py-14 text-center text-sm text-gray-500">No notifications in this view.</p>}
            {items.map(item => <NotificationCard key={item.id} item={item} expanded onView={f.view} onAskSarah={f.askSarah} onMarkRead={f.markRead} />)}
          </div>
          {f.feed?.nextBefore && (
            <div className="border-t border-gray-100 p-3 text-center dark:border-white/10">
              <button type="button" onClick={() => void f.loadMore()} disabled={f.loadingMore} className="rounded-full border border-gray-200 px-4 py-1.5 text-xs font-semibold text-gray-700 disabled:opacity-60 dark:border-white/10 dark:text-slate-200">{f.loadingMore ? 'Loading…' : 'Load older notifications'}</button>
            </div>
          )}
        </section>
      )}
    </main>
  )
}
