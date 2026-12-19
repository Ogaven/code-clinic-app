'use client'
import { Suspense } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import ConversationReview from '@/components/leads/ConversationReview'
function ReviewPage() {
  const params = useSearchParams()
  const dates = new URLSearchParams()
  for (const key of ['dateFrom','dateTo']) { const value=params.get(key); if(value) dates.set(key,value) }
  const token = typeof window !== 'undefined' ? localStorage.getItem('cc_token') : null
  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><h1 className="text-xl font-bold">Conversation classification</h1><Link href="/receptionist/leads" className="text-sm text-sky-600 font-semibold">New patient pipeline</Link></div>
    {dates.size>0&&<Link href="/receptionist/leads/review" className="text-sm text-sky-600 underline">Show all time</Link>}
    <ConversationReview key={params.toString()} token={token} inboxPath="/receptionist/ai-suite/inbox" standalone initialConversation={params.get('conversationId')} initialCategory={params.get('category')||'PENDING'} initialView={params.get('view')||'all'} dateQuery={dates.toString()} onSaved={()=>{}}/>
  </div>
}
export default function Page() { return <Suspense><ReviewPage/></Suspense> }
