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
  'what dental services do you offer',
  'what services does code clinic offer',
  'do you offer dental cleaning',
  'do you offer teeth whitening',
  'how much is a cleaning',
  'how much is dental cleaning',
  'how much is teeth whitening',
])

export function isRoutineServiceQuestion(text: string, bookingState: string): boolean {
  if (bookingState !== 'IDLE') return false
  return routineQuestions.has(text.trim().toLowerCase().replace(/[?.!]+$/, '').trim())
}
