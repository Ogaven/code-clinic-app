import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

/**
 * Application-wide inventory of files that call a hosted AI provider SDK or
 * endpoint directly. Text generation should go through the central router
 * (ai-workload-routing.ts / hosted-text.ts). Any new direct call site must be
 * reviewed for routing, privacy, metering and fallback before it is added here.
 */
const REVIEWED_DIRECT_CALLERS: Record<string, string> = {
  'ai-suite/agent/agent.service.ts': 'Sarah tool loop (routed tier, metered wrapper), legacy V1 and comment replies',
  'ai-suite/agent/deepseek-client.ts': 'DeepSeek adapter used by the router',
  'ai-suite/agent/hosted-text.ts': 'Central routed text generation',
  'ai-suite/agent/openai-responses-metered.ts': 'Budget-metered Responses wrapper',
  'ai-suite/agent/provider-config.ts': 'DeepSeek base URL constant',
  'ai-suite/agent/public-luna-client.ts': 'Fixed public prompt fallback',
  'ai-suite/knowledge/media-extract.service.ts': 'Vision and transcription (specialised)',
  'ai-suite/whatsapp/whatsapp.routes.ts': 'Inbound image, document and voice-note handling (specialised)',
  'ai-suite/whatsapp/whisper-metered.ts': 'Transcription (specialised)',
  'routes/agent.ts': 'Inbound media vision and transcription (specialised)',
  'routes/assistant.ts': 'Staff assistant tool loop (routed tier)',
  'routes/clinical.ts': 'Clinical documentation (Sol by policy)',
  'services/agent/unified-agent.ts': 'Voice agent tool loop (routed tier)',
  'services/knowledge/rag.ts': 'Embeddings, transcription and image ingestion (specialised)',
}

const DIRECT_CALL = /responses\.create\(|chat\.completions\.create\(|embeddings\.create\(|audio\.transcriptions\.create\(|api\.openai\.com|api\.deepseek\.com/

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path)
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : []
  })
}

describe('hosted AI provider call-site inventory', () => {
  it('only reviewed files call a provider directly', () => {
    const root = resolve(__dirname, '../..')
    const callers = sourceFiles(root)
      .filter(file => DIRECT_CALL.test(readFileSync(file, 'utf8')))
      .map(file => relative(root, file).split('\\').join('/'))
      .sort()
    expect(callers).toEqual(Object.keys(REVIEWED_DIRECT_CALLERS).sort())
  })

  it('migrated text workloads no longer hardcode a provider model', () => {
    const root = resolve(__dirname, '../..')
    for (const file of ['ai-suite/knowledge/knowledge-studio.routes.ts', 'routes/campaigns.ts',
      'ai-suite/scheduler/followup.service.ts', 'ai-suite/whatsapp/staff-relay.service.ts']) {
      const source = readFileSync(join(root, file), 'utf8')
      expect(source, file).not.toMatch(/gpt-5\.6-(?:luna|sol)|deepseek-flash|new OpenAI\(/)
      expect(source, file).toContain('completeHostedText')
    }
  })
})
