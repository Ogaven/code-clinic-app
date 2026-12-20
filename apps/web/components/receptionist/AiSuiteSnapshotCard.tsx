'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import NextImage from 'next/image'
import { ArrowUpRight, Bot, Phone, MessageSquareText } from 'lucide-react'
import { CompactCard } from './DashboardPrimitives'
import { dateQuery } from './GrowthCrmCard'

const PERIODS = [['today','Today'],['week','Week'],['month','Month'],['year','Year'],['all','All time']] as const
type Period = typeof PERIODS[number][0]
type Channel = { incomingThreads:number; outgoingOnly:number; incomingMessages:number; outgoingMessages:number; failedMessages:number; inboxChats:number; trackedPosts:number }
type Performance = {
  channels: Record<string, Channel>; incomingConversations:number; outboundOnly:number;
  receivedComments:number; commentThreads:number; aiAssigned:number; staffAssigned:number;
  recordedReplies:number; mayNeedReply:number; failedMessages:number; responseSample:number; averageResponseSeconds:number|null
}
const CHANNELS = [
  { key:'WHATSAPP', label:'WhatsApp', icon:'/icons/whatsapp.png' },
  { key:'INSTAGRAM', label:'Instagram messages', icon:'/icons/instagram.png' },
  { key:'FACEBOOK', label:'Facebook messages', icon:'/icons/facebook.png' },
  { key:'WEBSITE', label:'Website', icon:'/icons/website.png' },
  { key:'FACEBOOK_COMMENT', label:'Facebook comments', icon:'/icons/facebook.png', comment:true },
  { key:'INSTAGRAM_COMMENT', label:'Instagram comments', icon:'/icons/instagram.png', comment:true },
] as const

const fmt = (v: number) => v.toLocaleString('en-UG')
function duration(seconds: number | null) {
  if (seconds === null) return 'Not enough replies'
  if (seconds < 60) return seconds+' sec'
  if (seconds < 3600) return Math.round(seconds/60)+' min'
  return (seconds/3600).toFixed(1)+' hr'
}

export default function AiSuiteSnapshotCard({ inboxHref = '/receptionist/ai-suite/inbox' }: { inboxHref?: string } = {}) {
  const [period, setPeriod] = useState<Period>('today')
  const [data, setData] = useState<Performance | null>(null)
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const canOpenChannel = inboxHref.endsWith('/inbox')
  useEffect(() => {
    const controller = new AbortController()
    const token = localStorage.getItem('cc_token')
    setData(null); setError(false)
    fetch('/api-proxy/ai-suite/reception-performance?'+dateQuery(period), { headers:{ Authorization:'Bearer '+token }, cache:'no-store', signal:controller.signal })
      .then(async r => { if (!r.ok) throw Error('Unavailable'); return r.json() })
      .then(report => { if (!controller.signal.aborted) setData(report) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [period,retry])
  const tile = (label:string,value:string|number, detail?:string) => <div className="min-w-0 rounded-xl bg-slate-50 p-2.5 dark:bg-white/5"><p className="text-[11px] font-medium text-gray-600 dark:text-slate-300">{label}</p><p className="text-xl font-bold leading-tight text-clinic-navy dark:text-white">{typeof value==='number'?fmt(value):value}</p>{detail&&<p className="text-[10px] text-gray-500 dark:text-slate-400">{detail}</p>}</div>
  return <section aria-label="AI receptionist performance" data-testid="dashboard-ai-performance" className="min-w-0 w-full">
    <CompactCard title="AI Receptionist Performance" action={<Link href={inboxHref} className="flex shrink-0 items-center gap-1 text-[11px] font-bold text-clinic-blue hover:underline dark:text-cyan-400">{canOpenChannel?'Open inbox':'View follow-ups'} <ArrowUpRight size={12}/></Link>}>
      <div className="mb-3 flex flex-wrap gap-1" aria-label="AI reporting period">{PERIODS.map(([key,label])=><button type="button" key={key} aria-pressed={period===key} onClick={()=>{if(period!==key){setData(null);setPeriod(key)}}} className={'rounded-full px-2.5 py-1 text-[11px] font-semibold '+(period===key?'bg-[#1A237E] text-white':'bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-white')}>{label}</button>)}</div>
      {error ? <p role="alert" className="text-xs text-red-600">Figures unavailable. <button className="underline" onClick={()=>setRetry(n=>n+1)}>Try again</button></p> : !data ? <p role="status" className="text-xs text-gray-500">Loading recorded activity…</p> : <>
        <div className="grid grid-cols-2 gap-2">
          {tile('Incoming conversations',data.incomingConversations,'Unique conversations, not patients')}
          {tile('Outgoing-only conversations',data.outboundOnly,'Reminders, confirmations and other messages')}
          {tile('Recorded replies',data.recordedReplies,'Conversations with a reply after an enquiry')}
          {tile('May need a reply',data.mayNeedReply,'Excludes simple acknowledgements')}
        </div>
        <div className="mt-3 rounded-xl border border-gray-100 p-2.5 dark:border-white/10">
          <div className="flex items-center justify-between gap-2"><p className="flex items-center gap-1 text-xs font-semibold text-gray-700 dark:text-white"><Bot size={14}/> Currently assigned</p><span className="text-[10px] text-gray-500">Of incoming chats</span></div>
          <div className="mt-2 flex h-2 overflow-hidden rounded-full bg-gray-100 dark:bg-white/10">{data.incomingConversations>0&&<><span className="bg-blue-600" style={{width:100*data.aiAssigned/data.incomingConversations+'%'}}/><span className="bg-amber-400" style={{width:100*data.staffAssigned/data.incomingConversations+'%'}}/></>}</div>
          <div className="mt-1.5 flex justify-between text-[11px] font-semibold text-gray-700 dark:text-slate-200"><span>Sarah · {fmt(data.aiAssigned)}</span><span>Staff · {fmt(data.staffAssigned)}</span></div>
        </div>
        <div className="mt-2 grid grid-cols-2 gap-2">{tile('Average recorded first reply',duration(data.averageResponseSeconds),data.responseSample+' conversations measured')}{tile('Failed outgoing messages',data.failedMessages,'Recorded failures, all channels')}</div>
        <div className="mt-3 border-t border-gray-100 pt-2 dark:border-white/10">
          <div className="mb-1.5 flex justify-between gap-2 text-[11px]"><strong className="text-gray-700 dark:text-white">Communication channels</strong><span className="text-gray-500">Incoming / outgoing only</span></div>
          {CHANNELS.map(c=>{
            const stats=data.channels[c.key]
            const comment='comment' in c
            const content=<><span className="flex min-w-0 items-center gap-2 text-gray-700 dark:text-slate-200"><NextImage src={c.icon} alt="" width={16} height={16} className="shrink-0"/><span>{c.label}</span></span><span className="ml-auto shrink-0 text-right tabular-nums"><strong className="block text-clinic-navy dark:text-white">{comment?fmt(stats.incomingMessages)+' comments':fmt(stats.incomingThreads)+' / '+fmt(stats.outgoingOnly)}</strong><span className="block text-[10px] text-gray-500 dark:text-slate-400">{comment?fmt(stats.trackedPosts)+' posts tracked':fmt(stats.inboxChats)+' chats in inbox'}</span></span>{canOpenChannel&&<ArrowUpRight className="shrink-0 text-gray-400" size={12}/>}</>
            const cls='flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-2 text-[11px] hover:bg-slate-50 dark:hover:bg-white/5'
            return canOpenChannel?<Link key={c.key} href={inboxHref+'?channel='+c.key.toLowerCase()} className={cls} title={'Open '+c.label+' inbox (all dates)'}>{content}</Link>:<div key={c.key} className={cls}>{content}</div>
          })}
          {(['SMS','VOICE'] as const).map(key=>{const c=data.channels[key];return c.incomingThreads||c.outgoingOnly?<div key={key} className="flex items-center justify-between px-1.5 py-2 text-[11px]"><span className="flex items-center gap-2">{key==='SMS'?<MessageSquareText size={14}/>:<Phone size={14}/>} {key==='SMS'?'SMS':'Voice'}</span><strong>{fmt(c.incomingThreads)} / {fmt(c.outgoingOnly)}</strong></div>:null})}
        </div>
        <p className="mt-2 text-[10px] leading-snug text-gray-500 dark:text-slate-400">Inbox chat and tracked post totals are all-time; activity follows the selected period. Public comments are separate from private conversations. Reply figures are recorded activity, not proof of delivery or resolution. Booking attribution is not verified.</p>
      </>}
    </CompactCard>
  </section>
}
