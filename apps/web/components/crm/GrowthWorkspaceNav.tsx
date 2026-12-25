'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { BarChart3, CalendarCheck2, HeartHandshake, Megaphone, MessageSquareQuote, UsersRound } from 'lucide-react'
import { cn } from '@/lib/utils'

const WORKSPACES = [
  { key: 'overview', label: 'Overview', icon: BarChart3 },
  { key: 'today', label: 'Today', icon: CalendarCheck2 },
  { key: 'acquisition', label: 'Leads & Acquisition', icon: MessageSquareQuote },
  { key: 'marketing', label: 'Marketing', icon: Megaphone },
  { key: 'retention', label: 'Patient Retention', icon: HeartHandshake },
  { key: 'insights', label: 'Insights', icon: UsersRound },
] as const

export default function GrowthWorkspaceNav({ prefix = '' }: { prefix?: '' | '/receptionist' }) {
  const pathname = usePathname()
  const base = `${prefix}/crm`
  return <nav aria-label="Growth workspaces" className="flex gap-2 overflow-x-auto rounded-2xl border border-gray-100 bg-white p-2 dark:border-white/10 dark:bg-white/5">
    {WORKSPACES.map(({ key, label, icon: Icon }) => {
      const href = key === 'overview' ? base : `${base}/${key}`
      const active = pathname === href || (key !== 'overview' && pathname.startsWith(href + '/'))
      return <Link key={key} href={href} aria-current={active ? 'page' : undefined}
        className={cn('inline-flex shrink-0 items-center gap-2 rounded-xl px-3 py-2 text-xs font-semibold transition sm:text-sm',
          active ? 'bg-[#101f64] text-white shadow-sm' : 'text-gray-600 hover:bg-gray-100 dark:text-white/65 dark:hover:bg-white/10')}>
        <Icon size={15} aria-hidden />{label}
      </Link>
    })}
  </nav>
}
