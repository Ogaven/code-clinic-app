'use client'

import { ArrowRight, Sparkles } from 'lucide-react'
import { cn } from '@/lib/utils'
import { CATEGORY_META, URGENT_ICON, kampalaStamp, timeAgo, type NotificationItem } from '@/lib/notifications'

/**
 * One notification: coloured category icon, readable title, concise
 * description, timestamp, unread indicator, and the two actions every
 * actionable notification carries: View details and Ask Sarah.
 */
export default function NotificationCard({ item, onView, onAskSarah, onMarkRead, expanded = false }: {
  item: NotificationItem
  onView: (item: NotificationItem, href?: string) => void
  onAskSarah: (item: NotificationItem) => void
  onMarkRead?: (item: NotificationItem) => void
  expanded?: boolean
}) {
  const meta = CATEGORY_META[item.category] ?? CATEGORY_META.SYSTEM
  const Icon = meta.icon
  const important = item.priority === 'HIGH' || item.priority === 'URGENT'
  return (
    <article
      className={cn('group relative flex gap-3 px-4 py-3.5 transition',
        item.isRead ? 'bg-transparent' : 'bg-gradient-to-r from-cyan-50/80 to-transparent dark:from-cyan-400/[0.07]')}
      aria-label={`${item.isRead ? '' : 'Unread. '}${item.categoryLabel}: ${item.title}`}
    >
      <span className={cn('relative mt-0.5 grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-gradient-to-br text-white shadow-sm', meta.tint)} aria-hidden>
        <Icon size={18} strokeWidth={2.2} />
        {important && <span className="absolute -right-1 -top-1 grid h-4 w-4 place-items-center rounded-full bg-rose-500 ring-2 ring-white dark:ring-[#0c1b38]"><URGENT_ICON size={9} /></span>}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <button type="button" onClick={() => onView(item)} className="min-w-0 text-left">
            <span className={cn('block text-[13px] leading-snug text-gray-900 dark:text-white', item.isRead ? 'font-medium' : 'font-bold')}>{item.title}</span>
          </button>
          {!item.isRead && (
            <button type="button" onClick={() => onMarkRead?.(item)} title="Mark as read" aria-label="Mark as read"
              className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full bg-cyan-500 shadow-[0_0_0_3px_rgba(6,182,212,.18)] transition hover:scale-125" />
          )}
        </div>
        <p className={cn('mt-0.5 text-[12px] leading-relaxed text-gray-600 dark:text-slate-300', !expanded && 'line-clamp-3')}>{item.body}</p>
        {item.items && item.items.length > 0 && (
          <ul className="mt-2 space-y-1">
            {item.items.slice(0, 5).map(i => (
              <li key={i.title}>
                <button type="button" onClick={() => onView(item, i.href)} className="flex w-full items-center gap-2 rounded-lg bg-gray-50 px-2 py-1.5 text-left text-[11.5px] font-medium text-gray-700 hover:bg-gray-100 dark:bg-white/5 dark:text-slate-200 dark:hover:bg-white/10">
                  <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full bg-gradient-to-br', CATEGORY_META[i.category]?.tint)} />
                  <span className="min-w-0 flex-1 truncate">{i.title}</span>
                  <ArrowRight size={12} className="shrink-0 text-gray-400" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className={cn('rounded-full px-2 py-0.5 text-[10px] font-semibold', meta.ring)}>{meta.short}</span>
          <time dateTime={item.createdAt} title={kampalaStamp(item.createdAt)} className="text-[10.5px] text-gray-400 dark:text-slate-500">{timeAgo(item.createdAt)}</time>
          <span className="ml-auto flex items-center gap-1.5">
            {item.href && (
              <button type="button" onClick={() => onView(item)} className="inline-flex items-center gap-1 rounded-full border border-gray-200 px-2.5 py-1 text-[11px] font-semibold text-gray-700 transition hover:border-cyan-300 hover:text-cyan-700 dark:border-white/10 dark:text-slate-200 dark:hover:border-cyan-400/40">
                View details <ArrowRight size={11} aria-hidden />
              </button>
            )}
            {item.canAskSarah && (
              <button type="button" onClick={() => onAskSarah(item)} className="inline-flex items-center gap-1 rounded-full bg-gradient-to-r from-[#1A237E] to-[#29ABE2] px-2.5 py-1 text-[11px] font-semibold text-white shadow-sm transition hover:brightness-110">
                <Sparkles size={11} aria-hidden /> Ask Sarah
              </button>
            )}
          </span>
        </div>
      </div>
    </article>
  )
}
