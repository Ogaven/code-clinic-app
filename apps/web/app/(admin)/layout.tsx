'use client'

import TopBar from '@/components/layout/TopBar'
import SarahAssistant from '@/components/assistant/SarahAssistant'
import { AppTheme, applyTheme, readTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import { questrial } from '../fonts/questrial'
import { usePathname, useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import MobileHeader from '@/components/mobile/MobileHeader'
import MobileBottomNav from '@/components/mobile/MobileBottomNav'
import MobileProfileSheet from '@/components/mobile/MobileProfileSheet'
import { usePwaInstall } from '@/lib/pwaInstall'

const pageTitles: Record<string, string> = {
  '/dashboard': 'Overview', '/admin/dashboard': 'Overview', '/scheduling': 'Appointments', '/appointments': 'Appointments',
  '/patients': 'Patients', '/patients/walk-in': 'Walk-In Intake', '/stocks': 'Stocks & Inventory', '/employees': 'Staff List', '/audit-log': 'Audit Log',
  '/admin/staff/permissions': 'Staff Permissions', '/admin/staff/attendance': 'Staff Attendance', '/accounts': 'Accounts', '/reports': 'Reports',
  '/reports/clinical': 'Daily / Weekly Reports', '/reports/patient-flow': 'Patient Live Flow',
  '/reports/case-acceptance': 'Case Acceptance', '/ai-suite': 'Agent Control', '/ai-suite/inbox': 'Conversations',
  '/ai-suite/escalations': 'Escalations', '/ai-suite/calls': 'Call Logs', '/ai-suite/voice-studio': 'Voice Studio',
  '/ai-suite/knowledge-base': 'Knowledge Base', '/ai-suite/settings': 'AI Settings', '/ai-suite/followup-dashboard': 'Follow-ups',
  '/ai-suite/confirmation-dashboard': 'Confirmations', '/ai-suite/analytics': 'Analytics & Costs', '/campaigns': 'Campaigns',
  '/leads': 'Leads', '/quiz-funnels': 'Quiz Funnels', '/treatment-pipeline': 'Treatment Pipeline', '/referrals': 'Referrals', '/settings': 'Settings',
  '/treatment-coordination': 'Treatment Coordination', '/profile': 'My Profile',
  '/crm': 'CRM', '/crm/needs-attention': 'Needs Attention', '/crm/follow-ups': 'Follow-ups',
  '/crm/sources': 'Sources & Campaigns', '/crm/revenue': 'Revenue', '/crm/reports': 'CRM Reports',
}

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
  const [user, setUser] = useState<any>(null)
  const [theme, setTheme] = useState<AppTheme>('system')
  const [dark, setDark] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const profileBtnRef = useRef<HTMLButtonElement>(null)
  // Mounted here (always-on for the session), not inside MobileProfileSheet
  // (which only mounts when opened) — beforeinstallprompt fires once, early,
  // and a listener attached late would miss it.
  const pwaInstall = usePwaInstall()

  useEffect(() => {
    const stored = localStorage.getItem('cc_user')
    if (!stored) { router.push('/login'); return }
    const current = JSON.parse(stored)
    if (current.role === 'RECEPTIONIST') { router.replace('/receptionist/dashboard'); return }
    if (current.role === 'DOCTOR') { router.replace('/doctor/dashboard'); return }
    if (current.role === 'DEVELOPER') { router.replace('/developer/dashboard'); return }
    if (current.role === 'ACCOUNTS') {
      const allowed = ['/accounts', '/stocks', '/settings', '/support', '/profile']
      if (!allowed.some(prefix => pathname === prefix || pathname.startsWith(prefix + '/'))) { router.replace('/accounts/dashboard'); return }
    }
    setUser(current)
    const saved = readTheme()
    setTheme(saved); setDark(applyTheme(saved))

    const token = localStorage.getItem('cc_token')
    if (token) fetch('/api-proxy/auth/me', { headers: { Authorization: `Bearer ${token}` } })
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        if (data?.avatarUrl !== undefined) {
          setUser((previous: any) => previous ? { ...previous, avatarUrl: data.avatarUrl } : previous)
          localStorage.setItem('cc_user', JSON.stringify({ ...current, avatarUrl: data.avatarUrl }))
        }
      }).catch(() => {})
  }, [])

  useEffect(() => {
    const onAvatar = (event: Event) => setUser((previous: any) => previous ? { ...previous, avatarUrl: (event as CustomEvent).detail } : previous)
    // My Profile writes the new name straight to localStorage on save, but this
    // layout only reads localStorage once on mount — without this listener the
    // header keeps showing the old name until a full page reload remounts the
    // layout. Mirrors the existing cc-avatar-updated pattern above.
    const onProfile = (event: Event) => setUser((previous: any) => previous ? { ...previous, ...(event as CustomEvent).detail } : previous)
    const onTheme = (event: Event) => { const next = (event as CustomEvent).detail as AppTheme; setTheme(next); setDark(applyTheme(next)) }
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onSystem = () => { if (readTheme() === 'system') setDark(applyTheme('system')) }
    window.addEventListener('cc-avatar-updated', onAvatar); window.addEventListener('cc-profile-updated', onProfile); window.addEventListener('cc-theme', onTheme); media.addEventListener('change', onSystem)
    return () => { window.removeEventListener('cc-avatar-updated', onAvatar); window.removeEventListener('cc-profile-updated', onProfile); window.removeEventListener('cc-theme', onTheme); media.removeEventListener('change', onSystem) }
  }, [])

  const title = pageTitles[pathname] || (pathname.startsWith('/patients/') ? 'Patient Profile' : null)
    || Object.entries(pageTitles).find(([key]) => pathname.startsWith(key + '/'))?.[1] || 'Overview'

  function signOut() {
    localStorage.removeItem('cc_token'); localStorage.removeItem('cc_user')
    document.cookie = 'cc_token=; path=/; SameSite=Lax; max-age=0'
    window.location.href = '/login'
  }

  // The new mobile bottom-nav/header/profile-sheet is scoped to ADMIN only —
  // ACCOUNTS shares this layout but has its own restricted route allowlist
  // above and no equivalent mobile-nav config (out of this task's scope), so
  // it keeps the existing TopBar (with its own hamburger drawer) at every
  // width rather than losing navigation on mobile.
  const isAdmin = user?.role === 'ADMIN'

  return <div className={cn('cc-admin-shell flex h-screen flex-col overflow-hidden', questrial.variable, dark ? 'bg-transparent' : 'bg-clinic-bg')}>
    <div className={isAdmin ? 'hidden xl:block' : ''}>
      <TopBar title={title} user={user} theme={theme} onThemeChange={(next, isDark) => { setTheme(next); setDark(isDark) }} install={pwaInstall} />
    </div>
    {isAdmin && (
      <MobileHeader
        homeHref="/dashboard"
        notificationsHref="/admin/notifications"
        user={user}
        onProfileClick={() => setProfileOpen(true)}
        searchEndpoint="/api-proxy/patients"
        onSelectPatient={id => router.push(`/patients/${id}`)}
        profileButtonRef={profileBtnRef}
      />
    )}
    <main className={cn('flex-1 overflow-y-auto p-4 lg:p-6', isAdmin && 'pb-24 xl:pb-6')}>{children}</main>
    {isAdmin && <MobileBottomNav role="ADMIN" perms={{}} />}
    {isAdmin && profileOpen && (
      <MobileProfileSheet
        user={user}
        theme={theme}
        onThemeChange={(next, isDark) => { setTheme(next); setDark(isDark) }}
        profileHref="/profile"
        onClose={() => setProfileOpen(false)}
        onSignOut={signOut}
        install={pwaInstall}
        anchorRef={profileBtnRef}
      />
    )}
    <SarahAssistant />
  </div>
}
