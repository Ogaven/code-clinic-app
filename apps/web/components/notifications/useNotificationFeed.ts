'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  NOTIFICATIONS_CHANGED, announceNotificationsChanged, notificationsApi, openSarah, type Category, type Feed, type NotificationItem,
} from '@/lib/notifications'

/** Shared state for the bell panel and the history page. */
export function useNotificationFeed(options: { limit?: number; poll?: boolean } = {}) {
  const router = useRouter()
  const [category, setCategory] = useState<'ALL' | Category>('ALL')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [feed, setFeed] = useState<Feed | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const latest = useRef({ category, unreadOnly })
  latest.current = { category, unreadOnly }

  const load = useCallback(async () => {
    if (!localStorage.getItem('cc_token')) return
    try {
      const f = await notificationsApi.feed({ category: latest.current.category, unread: latest.current.unreadOnly, limit: options.limit ?? 30 })
      setFeed(f); setError(null)
    } catch (e) { setError((e as Error).message) }
  }, [options.limit])

  useEffect(() => { void load() }, [load, category, unreadOnly])
  useEffect(() => {
    const onChange = () => void load()
    const onWake = () => { if (document.visibilityState === 'visible') void load() }
    window.addEventListener(NOTIFICATIONS_CHANGED, onChange)
    document.addEventListener('visibilitychange', onWake)
    window.addEventListener('online', onWake)
    const timer = options.poll === false ? null : setInterval(() => void load(), 30_000)
    return () => {
      window.removeEventListener(NOTIFICATIONS_CHANGED, onChange)
      document.removeEventListener('visibilitychange', onWake)
      window.removeEventListener('online', onWake)
      if (timer) clearInterval(timer)
    }
  }, [load, options.poll])

  const markRead = useCallback(async (item: NotificationItem) => {
    if (item.isRead) return
    setFeed(f => f && { ...f, unread: Math.max(0, f.unread - 1), notifications: f.notifications.map(n => (n.id === item.id ? { ...n, isRead: true } : n)), unreadByCategory: { ...f.unreadByCategory, [item.category]: Math.max(0, (f.unreadByCategory[item.category] ?? 1) - 1) } })
    await notificationsApi.read(item.id).catch(() => {})
    announceNotificationsChanged()
  }, [])

  const markAll = useCallback(async () => {
    await notificationsApi.readAll(category).catch(() => {})
    announceNotificationsChanged()
    await load()
  }, [category, load])

  const loadMore = useCallback(async () => {
    if (!feed?.nextBefore) return
    setLoadingMore(true)
    try {
      const more = await notificationsApi.feed({ category, unread: unreadOnly, before: feed.nextBefore, limit: options.limit ?? 30 })
      setFeed(f => f && { ...f, notifications: [...f.notifications, ...more.notifications], nextBefore: more.nextBefore })
    } finally { setLoadingMore(false) }
  }, [feed, category, unreadOnly, options.limit])

  const view = useCallback((item: NotificationItem, href?: string) => {
    void markRead(item)
    const target = href ?? item.href
    if (target) router.push(target)
  }, [markRead, router])

  const askSarah = useCallback((item: NotificationItem) => {
    void markRead(item)
    openSarah({ notificationId: item.id, title: item.title })
  }, [markRead])

  return { feed, error, category, setCategory, unreadOnly, setUnreadOnly, markRead, markAll, loadMore, loadingMore, view, askSarah, reload: load }
}
