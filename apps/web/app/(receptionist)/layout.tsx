'use client'

import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { HelpCircle, X, Send, CheckCircle2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { AppTheme, applyTheme, readTheme } from '@/lib/theme'
import { questrial } from '../fonts/questrial'
import ReceptionistTopBar from '@/components/layout/ReceptionistTopBar'
import SarahAssistant from '@/components/assistant/SarahAssistant'
import MobileHeader from '@/components/mobile/MobileHeader'
import MobileBottomNav from '@/components/mobile/MobileBottomNav'
import MobileProfileSheet from '@/components/mobile/MobileProfileSheet'
import { usePwaInstall } from '@/lib/pwaInstall'
import { refreshToken } from '@/lib/api'
import { enableOneSignalNotifications, getOneSignalSubscriptionState } from '@/lib/onesignal'

async function fetchLivePerms(token: string): Promise<Record<string, boolean>> {
  try {
    const res = await fetch('/api-proxy/staff/permissions/me', {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (res.ok) return await res.json()
  } catch {}
  return {}
}

// ── Help / Support Modal ─────────────────────────────────────
function HelpModal({ onClose }: { onClose: () => void }) {
  const [type,    setType]    = useState('Bug')
  const [subject, setSubject] = useState('')
  const [desc,    setDesc]    = useState('')
  const [priority,setPri]     = useState('Normal')
  const [sending, setSending] = useState(false)
  const [sent,    setSent]    = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!subject.trim() || !desc.trim()) return
    setSending(true)
    // Simulate sending ticket to developer
    await new Promise(r => setTimeout(r, 1500))
    setSending(false)
    setSent(true)
    setTimeout(onClose, 2500)
  }

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-fade-in">
      <div className="bg-white dark:bg-[#0e2045] rounded-3xl shadow-2xl border border-gray-100 dark:border-white/10 w-full max-w-lg overflow-hidden animate-fade-in-up">

        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-6 pb-4 border-b border-gray-100 dark:border-white/8">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl flex items-center justify-center"
              style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>
              <HelpCircle size={18} className="text-white" />
            </div>
            <div>
              <h2 className="text-base font-black text-gray-800 dark:text-white">Get Help</h2>
              <p className="text-xs text-gray-400 dark:text-white/40">Submit a ticket · Sarah AI can help too</p>
            </div>
          </div>
          <button onClick={onClose}
            className="w-8 h-8 rounded-xl flex items-center justify-center hover:bg-gray-100 dark:hover:bg-white/8 transition-colors text-gray-400">
            <X size={16} />
          </button>
        </div>

        {sent ? (
          <div className="flex flex-col items-center justify-center gap-3 py-14 px-6 text-center">
            <div className="w-16 h-16 rounded-full bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center mb-2">
              <CheckCircle2 size={32} className="text-emerald-500" />
            </div>
            <h3 className="text-lg font-black text-gray-800 dark:text-white">Ticket Submitted!</h3>
            <p className="text-sm text-gray-500 dark:text-white/50">The developer has been notified. You{"'"}ll hear back shortly.</p>
          </div>
        ) : (
          <form onSubmit={submit} className="p-6 space-y-4">
            {/* Type + Priority */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-bold text-gray-500 dark:text-white/50 mb-1.5 block">Issue Type</label>
                <select value={type} onChange={e => setType(e.target.value)}
                  className="w-full px-3 py-2.5 text-sm border border-gray-200 dark:border-white/10 rounded-xl bg-gray-50 dark:bg-white/5 text-gray-800 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500/30">
                  {['Bug', 'Feature Request', 'Question', 'Urgent'].map(t => <option key={t}>{t}</option>)}
                </select>
              </div>
              <div>
                <label className="text-xs font-bold text-gray-500 dark:text-white/50 mb-1.5 block">Priority</label>
                <select value={priority} onChange={e => setPri(e.target.value)}
                  className="w-full px-3 py-2.5 text-sm border border-gray-200 dark:border-white/10 rounded-xl bg-gray-50 dark:bg-white/5 text-gray-800 dark:text-white focus:outline-none focus:ring-2 focus:ring-cyan-500/30">
                  {['Low', 'Normal', 'High', 'Critical'].map(p => <option key={p}>{p}</option>)}
                </select>
              </div>
            </div>

            {/* Subject */}
            <div>
              <label className="text-xs font-bold text-gray-500 dark:text-white/50 mb-1.5 block">Subject *</label>
              <input
                value={subject} onChange={e => setSubject(e.target.value)}
                placeholder="Brief summary of the issue..."
                className="w-full px-3 py-2.5 text-sm border border-gray-200 dark:border-white/10 rounded-xl bg-gray-50 dark:bg-white/5 text-gray-800 dark:text-white placeholder-gray-400 dark:placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-cyan-500/30"
              />
            </div>

            {/* Description */}
            <div>
              <label className="text-xs font-bold text-gray-500 dark:text-white/50 mb-1.5 block">Description *</label>
              <textarea
                value={desc} onChange={e => setDesc(e.target.value)}
                rows={4}
                placeholder="Describe the issue in detail — steps to reproduce, what you expected vs what happened..."
                className="w-full px-3 py-2.5 text-sm border border-gray-200 dark:border-white/10 rounded-xl bg-gray-50 dark:bg-white/5 text-gray-800 dark:text-white placeholder-gray-400 dark:placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-cyan-500/30 resize-none"
              />
            </div>

            {/* Actions */}
            <div className="flex items-center gap-3 pt-1">
              <button type="button" onClick={onClose}
                className="flex-1 px-4 py-2.5 rounded-xl border border-gray-200 dark:border-white/10 text-sm font-semibold text-gray-600 dark:text-white/70 hover:bg-gray-50 dark:hover:bg-white/5 transition-colors">
                Cancel
              </button>
              <button type="submit" disabled={sending || !subject.trim() || !desc.trim()}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-black text-white transition-all disabled:opacity-50"
                style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)', boxShadow: '0 4px 16px rgba(41,171,226,0.35)' }}>
                {sending ? (
                  <><div className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin" /> Sending...</>
                ) : (
                  <><Send size={14} /> Send Ticket</>
                )}
              </button>
            </div>

            <p className="text-xs text-gray-400 dark:text-white/30 text-center">
              Or open <strong className="text-cyan-500">Sarah AI</strong> on the dashboard — she can also create support tickets for you.
            </p>
          </form>
        )}
      </div>
    </div>
  )
}

// ── Notification permission helper ────────────────────────────
async function requestNotificationPermission() {
  if (!('Notification' in window)) return 'not-supported'
  if (Notification.permission === 'granted') return 'granted'
  if (Notification.permission !== 'denied') {
    try {
      const perm = await Notification.requestPermission()
      return perm
    } catch {
      return 'not-supported'
    }
  }
  return Notification.permission
}

function showLocalNotification(title: string, body: string, url?: string) {
  if (!('Notification' in window)) return
  if (Notification.permission !== 'granted') return
  const opts: NotificationOptions = { body, icon: '/icon.png', badge: '/icon.png', tag: 'codeclinic', data: { url } }
  // Mobile browsers require going through the ServiceWorker
  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    navigator.serviceWorker.ready.then(reg => reg.showNotification(title, opts)).catch(() => {})
    return
  }
  // Desktop fallback
  try {
    const n = new Notification(title, opts)
    if (url) n.onclick = () => { window.focus(); window.location.href = url }
  } catch {}
}

export default function ReceptionistLayout({ children }: { children: React.ReactNode }) {
  const router    = useRouter()
  const [user, setUser]         = useState<any>(null)
  const [permsMap, setPermsMap] = useState<Record<string, boolean>>({})
  const [unread, setUnread]     = useState(0)
  const [theme, setTheme]       = useState<AppTheme>('system')
  const [dark, setDark]         = useState(false)
  const [showHelp, setShowHelp] = useState(false)
  const [notifPerm, setNotifPerm] = useState<string>('default')
  const [notifications, setNotifications] = useState<any[]>([])
  const [profileOpen, setProfileOpen] = useState(false)
  const profileBtnRef = useRef<HTMLButtonElement>(null)
  // Mounted here (always-on for the session), not inside MobileProfileSheet
  // (which only mounts when opened) — beforeinstallprompt fires once, early,
  // and a listener attached late would miss it.
  const pwaInstall = usePwaInstall()

  const API = '/api-proxy'

  useEffect(() => {
    const stored = localStorage.getItem('cc_user')
    if (!stored) { router.push('/login'); return }
    const u = JSON.parse(stored)
    // Redirect non-receptionist/non-doctor users to their own app
    if (u.role !== 'RECEPTIONIST' && u.role !== 'DOCTOR') {
      const map: Record<string, string> = {
        ADMIN: '/dashboard', DEVELOPER: '/developer/dashboard',
        ACCOUNTS: '/accounts/dashboard',
      }
      router.replace(map[u.role] || '/login')
      return
    }
    setUser(u)
    const tok = localStorage.getItem('cc_token') || ''
    // Refresh token at mount so cookie has latest permissions for middleware enforcement
    refreshToken()
      .then(fresh => fetchLivePerms(fresh ?? tok))
      .then(p => setPermsMap(p))
      .catch(() => fetchLivePerms(tok).then(p => setPermsMap(p)))
    refreshAvatar(u)
    fetchUnread()
    const t = setInterval(() => fetchUnread(), 10000)
    const saved = readTheme()
    setTheme(saved); setDark(applyTheme(saved))
    if ('Notification' in window) {
      setNotifPerm(Notification.permission)
      if (Notification.permission === 'granted') {
        getOneSignalSubscriptionState().then(state => {
          // If browser permission survived but the OneSignal subscription did
          // not, show the enable nudge again instead of falsely treating this
          // reception device as ready for background push.
          if (!state.optedIn) setNotifPerm('default')
        })
      }
    }
    return () => clearInterval(t)
  }, [])

  // Reconnect/foreground resync — the 10s poll above only catches missed
  // notifications on its own schedule, which can leave the badge stale for
  // up to 10s (or longer if the device was actually offline) after coming
  // back. Force an immediate refresh the moment the tab is foregrounded or
  // the browser regains connectivity, same trigger AuthSessionBootstrap
  // already uses to resync the push subscription.
  useEffect(() => {
    const onWake = () => { if (document.visibilityState === 'visible') fetchUnread() }
    document.addEventListener('visibilitychange', onWake)
    window.addEventListener('online', onWake)
    window.addEventListener('focus', onWake)
    return () => {
      document.removeEventListener('visibilitychange', onWake)
      window.removeEventListener('online', onWake)
      window.removeEventListener('focus', onWake)
    }
  }, [])

  useEffect(() => {
    const onAvatar = (e: Event) => setUser((prev: any) => prev ? { ...prev, avatarUrl: (e as CustomEvent).detail } : prev)
    const onProfile = (e: Event) => setUser((prev: any) => prev ? { ...prev, ...(e as CustomEvent).detail } : prev)
    const onTheme = (e: Event) => { const next = (e as CustomEvent).detail as AppTheme; setTheme(next); setDark(applyTheme(next)) }
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const onSystem = () => { if (readTheme() === 'system') setDark(applyTheme('system')) }
    window.addEventListener('cc-avatar-updated', onAvatar)
    window.addEventListener('cc-profile-updated', onProfile)
    window.addEventListener('cc-theme', onTheme)
    media.addEventListener('change', onSystem)
    return () => {
      window.removeEventListener('cc-avatar-updated', onAvatar)
      window.removeEventListener('cc-profile-updated', onProfile)
      window.removeEventListener('cc-theme', onTheme)
      media.removeEventListener('change', onSystem)
    }
  }, [])

  async function fetchUnread() {
    try {
      const token = localStorage.getItem('cc_token')
      const res = await fetch(`${API}/receptionist/notifications`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      if (res.ok) {
        const data = await res.json()
        const count = data.unread || 0
        setNotifications(data.notifications?.slice(0, 20) || [])
        setUnread(prev => {
          if (count > prev && prev >= 0 && 'Notification' in window) {
            const unreadItems: any[] = (data.notifications || []).filter((n: any) => !n.isRead)
            const latest = unreadItems[0]
            if (Notification.permission === 'granted' && latest) {
              showLocalNotification(
                latest.title || 'New Notification',
                latest.body || latest.message || `You have ${count} unread messages.`,
                '/receptionist/communications',
              )
            }
          }
          return count
        })
      }
    } catch {}
  }

  function refreshAvatar(u: any) {
    const url = u.avatarUrl || u.avatar || null
    if (url) return
    const token = localStorage.getItem('cc_token')
    fetch('/api-proxy/auth/me', { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (data?.avatarUrl) {
          setUser((prev: any) => prev ? { ...prev, avatarUrl: data.avatarUrl } : prev)
          localStorage.setItem('cc_user', JSON.stringify({ ...u, avatarUrl: data.avatarUrl }))
        }
      })
      .catch(() => {})
  }

  async function markOneRead(id: string) {
    try {
      const token = localStorage.getItem('cc_token')
      await fetch(`${API}/receptionist/notifications/${id}/read`, { method: 'PUT', headers: { Authorization: `Bearer ${token}` } })
    } catch {}
  }

  async function markAllRead() {
    try {
      const token = localStorage.getItem('cc_token')
      await fetch(`${API}/receptionist/notifications/mark-read`, { method: 'PUT', headers: { Authorization: `Bearer ${token}` } })
      setUnread(0)
      setNotifications(n => n.map(x => ({ ...x, isRead: true })))
    } catch {}
  }

  function openNotification(n: any) {
    if (!n.isRead) {
      setNotifications(prev => prev.map(x => x.id === n.id ? { ...x, isRead: true } : x))
      setUnread(u => Math.max(0, u - 1))
      markOneRead(n.id)
    }
    if (n.href) router.push(n.href)
    else router.push('/receptionist/communications')
  }

  async function handleEnableNotifications() {
    // Reception previously used Notification.requestPermission() directly.
    // That granted browser permission but did NOT guarantee a OneSignal
    // subscription/External ID, so the UI could say enabled while server-side
    // operational pushes had nowhere to go. Use the same OneSignal enrollment
    // path as Admin/Doctor and bind it to this authenticated receptionist.
    const enabled = await enableOneSignalNotifications()
    setNotifPerm(enabled ? 'granted' : ('Notification' in window ? Notification.permission : 'not-supported'))
  }

  function signOut() {
    localStorage.removeItem('cc_token'); localStorage.removeItem('cc_user')
    document.cookie = 'cc_token=; path=/; SameSite=Lax; max-age=0'
    window.location.href = '/login'
  }

  return (
    <div className={cn('cc-receptionist-shell flex h-screen flex-col overflow-hidden', questrial.variable, dark ? 'bg-transparent' : 'bg-clinic-bg')}>
      {showHelp && <HelpModal onClose={() => setShowHelp(false)} />}

      {/* Desktop floating-pill header — unchanged, xl breakpoint and up. */}
      <div className="hidden xl:block">
        <ReceptionistTopBar
          user={user}
          perms={permsMap}
          theme={theme}
          onThemeChange={(next, isDark) => { setTheme(next); setDark(isDark) }}
          unread={unread}
          notifications={notifications}
          onNotificationsOpen={fetchUnread}
          onMarkAllRead={markAllRead}
          onOpenNotification={openNotification}
          onOpenHelp={() => setShowHelp(true)}
          install={pwaInstall}
        />
      </div>

      {/* Mobile/tablet header — compact, logo + search/notifications/profile only. */}
      {user && (
        <MobileHeader
          homeHref="/receptionist/dashboard"
          notificationsHref="/receptionist/notifications"
          unread={unread}
          user={user}
          onProfileClick={() => setProfileOpen(true)}
          searchEndpoint="/api-proxy/patients"
          onSelectPatient={id => router.push(`/receptionist/patients/${id}`)}
          profileButtonRef={profileBtnRef}
        />
      )}

      {/* Notification-permission nudge (only until granted/denied) */}
      {notifPerm !== 'granted' && notifPerm !== 'denied' && (
        <div className="px-4 lg:px-6 -mt-1 mb-1">
          <button onClick={handleEnableNotifications}
            className="flex items-center gap-1.5 text-[11px] font-medium text-amber-600 dark:text-amber-400 hover:underline">
            Enable browser notifications
          </button>
        </div>
      )}

      <main className="flex-1 overflow-y-auto pb-24 xl:pb-0">{children}</main>

      <MobileBottomNav role="RECEPTIONIST" perms={permsMap} />
      {profileOpen && user && (
        <MobileProfileSheet
          user={user}
          theme={theme}
          onThemeChange={(next, isDark) => { setTheme(next); setDark(isDark) }}
          profileHref="/receptionist/profile"
          onClose={() => setProfileOpen(false)}
          onSignOut={signOut}
          install={pwaInstall}
          anchorRef={profileBtnRef}
        />
      )}

      {/* Global Sarah chatbot bubble — persists across every Receptionist
          route now, not just Dashboard (see SarahChatbot.tsx). */}
      <SarahAssistant />
    </div>
  )
}
