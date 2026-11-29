import { prisma } from '../../lib/prisma'

export const SARAH_ROUTING_KEY = 'sarah_provider_routing'
export const defaultRouting = { routineLuna: true, publicDeepSeek: false }

export async function readSarahRouting(): Promise<typeof defaultRouting> {
  try {
    const setting = await prisma.appSetting.findUnique({ where: { key: SARAH_ROUTING_KEY } })
    if (!setting) return defaultRouting
    const value = JSON.parse(setting.value)
    if (typeof value.routineLuna !== 'boolean' || typeof value.publicDeepSeek !== 'boolean') {
      return { routineLuna: false, publicDeepSeek: false }
    }
    return { routineLuna: value.routineLuna, publicDeepSeek: value.publicDeepSeek }
  } catch {
    return { routineLuna: false, publicDeepSeek: false }
  }
}

const routineQuestions = new Set([
  'what services do you offer',
  'what services are available',
  'what dental services are available',
  'can you tell me about your services',
  'what are your prices',
  'do you have a price list',
  'what does dental cleaning cost',
  'what does teeth whitening cost',
  'how much does dental cleaning cost',
  'how much does teeth whitening cost',
  'what dental services do you offer',
  'what services does code clinic offer',
  'do you offer dental cleaning',
  'do you offer teeth whitening',
  'how much is a cleaning',
  'how much is dental cleaning',
  'how much is teeth whitening',
])

function normalizeStandaloneMessage(text: string): string {
  return text.trim().toLowerCase().replace(/[?.!]+$/, '').trim()
}

export function matchLocalCourtesyReply(text: string, hasPreviousReply: boolean): string | null {
  const message = normalizeStandaloneMessage(text)
  if (!hasPreviousReply && ['hi', 'hello', 'hey', 'hullo'].includes(message)) {
    return 'Hi! I’m Sarah from Code Clinic. How can I help you today? 😊'
  }
  if (hasPreviousReply && ['thanks', 'thank you', 'thanks sarah', 'thank you sarah'].includes(message)) {
    return 'You’re welcome! 😊'
  }
  return null
}

export function isRoutineServiceQuestion(text: string, bookingState: string): boolean {
  if (bookingState !== 'IDLE') return false
  return routineQuestions.has(normalizeStandaloneMessage(text))
}

const availabilityQuestions = new Set([
  'what appointments are available for dental cleaning',
  'are there any appointments available for dental cleaning',
  'do you have availability for dental cleaning',
  'what appointments are available for teeth whitening',
  'are there any appointments available for teeth whitening',
  'do you have availability for teeth whitening',
])

export function isRoutineAvailabilityQuestion(text: string, bookingState: string): boolean {
  return bookingState === 'IDLE' && availabilityQuestions.has(normalizeStandaloneMessage(text))
}
