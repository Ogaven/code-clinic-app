'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Check, Search } from 'lucide-react'

type RecordRow = { id: string; name: string | null; ownerName: string | null; channel: string; createdAt: string; engaged: boolean; booked: boolean; attended: boolean }
type Milestone = 'all' | 'new' | 'engaged' | 'booked' | 'attended'
const milestone = (item: RecordRow): Exclude<Milestone,'all'> => item.attended ? 'attended' : item.booked ? 'booked' : item.engaged ? 'engaged' : 'new'
const labels = { all: 'All enquiries', new: 'New Enquiry', engaged: 'Engaged', booked: 'Booked', attended: 'Attended' }
const day = (date: Date) => new Date(date.getTime()+3*3600000).toISOString().slice(0,10)

export default function GrowthAcquisition({ prefix = '' }: { prefix?: '' | '/receptionist' }) {
  const [from,setFrom] = useState(day(new Date(Date.now()-29*86400000)))
  const [to,setTo] = useState(day(new Date()))
  const [records,setRecords] = useState<RecordRow[] | null>(null)
  const [error,setError] = useState('')
  const [filter,setFilter] = useState<Milestone>('all')
  const [search,setSearch] = useState('')
  const [revision,setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setRecords(null);setError('')
    fetch(`/api-proxy/crm-automation/growth/acquisition?dateFrom=${encodeURIComponent(from+'T00:00:00+03:00')}&dateTo=${encodeURIComponent(to+'T23:59:59.999+03:00')}`,{ headers:{Authorization:`Bearer ${localStorage.getItem('cc_token')}`},cache:'no-store',signal:controller.signal })
      .then(async response=>{if(!response.ok)throw new Error('Could not load verified enquiries');return response.json()})
      .then(data=>{if(!controller.signal.aborted)setRecords(data.records)})
      .catch(()=>{if(!controller.signal.aborted)setError('Could not load verified enquiries. Try again.')})
    return ()=>controller.abort()
  },[from,to,revision])
  const rows = (records ?? []).filter(row => (filter === 'all' || milestone(row) === filter) && [row.name,row.ownerName,row.channel].some(value => (value ?? '').toLowerCase().includes(search.toLowerCase())))
  return <section className="rounded-2xl border border-gray-100 bg-white p-4 dark:border-white/10 dark:bg-white/5">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-bold text-gray-900 dark:text-white">Verified acquisition milestones</h2><p className="text-xs text-gray-500">Each enquiry appears in its furthest verified milestone. Direct bookings may not have engagement evidence.</p></div><button onClick={()=>setRevision(x=>x+1)} className="rounded-lg border px-3 py-2 text-xs font-semibold dark:border-white/10">Refresh</button></div>
    <div className="mt-3 flex flex-wrap gap-2"><label className="text-xs text-gray-500">From <input type="date" value={from} onChange={event=>setFrom(event.target.value)} className="rounded-lg border px-2 py-1 dark:bg-white/5 dark:border-white/10"/></label><label className="text-xs text-gray-500">To <input type="date" value={to} onChange={event=>setTo(event.target.value)} className="rounded-lg border px-2 py-1 dark:bg-white/5 dark:border-white/10"/></label></div>
    {error ? <p role="alert" className="mt-3 text-sm text-amber-700 dark:text-amber-300">{error}</p> : !records ? <p className="p-4 text-sm text-gray-500">Loading verified enquiries…</p> : <>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">{(Object.keys(labels) as Milestone[]).map(key => <button key={key} onClick={()=>setFilter(key)} aria-pressed={filter===key} className={`rounded-xl border p-3 text-left text-xs ${filter===key?'border-cyan-500 bg-cyan-50 dark:bg-cyan-400/10':'border-gray-100 dark:border-white/10'}`}>{labels[key]}<b className="mt-1 block text-xl">{key==='all'?records.length:records.filter(record=>milestone(record)===key).length}</b></button>)}</div>
      <label className="mt-3 flex items-center gap-2 rounded-xl border px-3 py-2 dark:border-white/10"><Search size={16}/><input placeholder="Search name, owner or channel" aria-label="Search verified enquiries" value={search} onChange={event=>setSearch(event.target.value)} className="min-w-0 flex-1 bg-transparent text-sm outline-none"/></label>
      <div className="mt-3 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr>{['Enquiry','Owner','Engaged','Booked','Attended'].map(label=><th key={label} className="p-2 text-xs text-gray-500">{label}</th>)}</tr></thead><tbody>{rows.map(row=><tr key={row.id} className="border-t dark:border-white/10"><td className="p-2"><Link href={`${prefix}/leads?open=${encodeURIComponent(row.id)}`} className="font-semibold text-sky-700 hover:underline dark:text-sky-300">{row.name||'Name not recorded'}</Link><p className="text-xs text-gray-500">{row.channel.replaceAll('_',' ')} · {new Date(row.createdAt).toLocaleDateString('en-GB',{timeZone:'Africa/Kampala'})}</p></td><td className="p-2">{row.ownerName??'Unassigned'}</td>{[row.engaged,row.booked,row.attended].map((complete,i)=><td key={i} className="p-2">{complete?<Check size={17} className="text-emerald-600" aria-label="Verified"/>:<span className="text-gray-400">—</span>}</td>)}</tr>)}</tbody></table></div>
      {!rows.length && <p className="p-4 text-sm text-gray-500">No verified enquiries match the selected dates and filters. Unreviewed records remain in Review conversations.</p>}
    </>}
  </section>
}
