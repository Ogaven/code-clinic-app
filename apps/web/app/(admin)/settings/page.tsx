'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { UserCog, Shield, ScrollText, Settings2, CalendarClock } from 'lucide-react'

export default function SettingsPage() {
  const [user, setUser] = useState<any>(null)
  const [weekdayGoal, setWeekdayGoal] = useState('')
  const [saturdayGoal, setSaturdayGoal] = useState('')
  const [goalMessage, setGoalMessage] = useState('')

  useEffect(() => {
    const stored = localStorage.getItem('cc_user')
    if (stored) setUser(JSON.parse(stored))
    const token = localStorage.getItem('cc_token')
    if (token) fetch('/api-proxy/scheduling/practice-production-goals', { headers: { Authorization: 'Bearer ' + token } })
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (!data) return
        setWeekdayGoal(data.weekdayProductionGoalUGX == null ? '' : String(data.weekdayProductionGoalUGX))
        setSaturdayGoal(data.saturdayProductionGoalUGX == null ? '' : String(data.saturdayProductionGoalUGX))
      }).catch(() => setGoalMessage('Production goals could not be loaded'))
  }, [])

  if (!user) return null

  return (
    <div className="max-w-3xl mx-auto space-y-6 animate-fade-in">

      {/* Header */}
      <div>
        <h2 className="text-xl font-semibold text-clinic-navy dark:text-white">Settings</h2>
        <p className="text-sm text-gray-400 mt-0.5">Clinic and application configuration</p>
      </div>

      {user.role === 'ADMIN' ? (
        <>
        <section className="rounded-2xl border border-gray-100 bg-white p-6 shadow-sm dark:border-white/10 dark:bg-white/5">
          <h3 className="font-semibold text-clinic-navy dark:text-white">Business goals</h3>
          <p className="mt-1 text-xs text-gray-500">Daily production goals for each working day, plus acceptance, attendance, capacity, satisfaction and collection targets. Changes take effect on a chosen date after management approval, and past reports keep the goals that applied at the time.</p>
          {(weekdayGoal || saturdayGoal) && <p className="mt-3 text-xs text-gray-600 dark:text-slate-300">Original goals on record: Monday–Friday UGX {Number(weekdayGoal || 0).toLocaleString()}, Saturday UGX {Number(saturdayGoal || 0).toLocaleString()}.</p>}
          <Link href="/practice-intelligence?period=month#goals" className="mt-4 inline-flex rounded-lg bg-clinic-navy px-4 py-2 text-sm font-semibold text-white">Open Business Goals</Link>
          {goalMessage && <p role="status" className="mt-2 text-xs text-gray-600 dark:text-slate-300">{goalMessage}</p>}
        </section>
        <section className="bg-white dark:bg-white/5 rounded-2xl shadow-sm border border-gray-100 dark:border-white/10 p-6">
          <h3 className="font-semibold text-clinic-navy dark:text-white mb-1">Practice Administration</h3>
          <p className="text-xs text-gray-400 mb-4">Manage staff access and review operational activity.</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {[
              { href: '/employees', label: 'Staff List', icon: UserCog },
              { href: '/admin/staff/attendance', label: 'Staff Attendance', icon: CalendarClock },
              { href: '/admin/staff/permissions', label: 'Staff Permissions', icon: Shield },
              { href: '/audit-log', label: 'Audit Log', icon: ScrollText },
            ].map(({ href, label, icon: Icon }) => (
              <Link key={href} href={href}
                className="flex items-center gap-3 rounded-xl border border-gray-100 dark:border-white/10 p-3 text-sm font-semibold text-gray-700 dark:text-gray-200 hover:border-cyan-300 hover:bg-cyan-50/50 dark:hover:bg-cyan-400/5 transition-colors">
                <span className="grid h-9 w-9 place-items-center rounded-lg bg-cyan-50 dark:bg-cyan-400/10 text-cyan-600 dark:text-cyan-300"><Icon size={16} /></span>
                {label}
              </Link>
            ))}
          </div>
        </section>
        </>
      ) : (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-gray-100 dark:border-white/10 bg-white dark:bg-white/5 py-16 text-center">
          <span className="grid h-12 w-12 place-items-center rounded-full bg-gray-50 text-gray-300 dark:bg-white/5 dark:text-slate-500">
            <Settings2 size={20} />
          </span>
          <p className="text-sm font-semibold text-gray-600 dark:text-slate-300">No clinic settings for your role</p>
          <p className="max-w-xs text-xs text-gray-400">Looking for your personal details or password? Open My Profile from the profile menu.</p>
        </div>
      )}

    </div>
  )
}
