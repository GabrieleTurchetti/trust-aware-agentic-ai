/**
 * Shared fixtures: a whole deployment (chain, identities, credentials, agent
 * processes and the Assistant) on test ports, with its own data folder and
 * event log.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MessageSendParams } from '@a2a-js/sdk'
import { ClientFactory } from '@a2a-js/sdk/client'
import { LogLevel, setLogLevel } from '@google/adk'
import { type CheckEvent, EventLog, readEvents } from 'trust-aware-agentic-ai'
import { ssiClientFactory } from 'trust-aware-agentic-ai/adk'
import type { Ports } from '../src/cast.js'
import { type AgentProcess, startAgents, stopAgents } from '../src/launcher.js'
import { RuleBasedModel } from '../src/models.js'
import { type AssistantRuntime, openAssistant } from '../src/scenario.js'
import { setupWorld, type World } from '../src/setup.js'

/** Root of this example: the tests write their event logs under its events/ folder. */
export const EXAMPLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Ports of the test files, different from the demo's (8560, 9201 to 9205) and
 * from each other, so that everything can run at the same time.
 */
export const TEST_PORTS = {
  scenario: { chain: 8561, booking: 9301, ita: 9302, 'airline-b': 9303, grandhotel: 9304, 'hotel-b': 9305 },
  baseline: { chain: 8562, booking: 9311, ita: 9312, 'airline-b': 9313, grandhotel: 9314, 'hotel-b': 9315 },
} as const satisfies Record<string, Ports>

export interface Running {
  world: World
  agents: AgentProcess[]
  assistant: AssistantRuntime
  log: EventLog
  /** The events of this run so far, from every process. */
  events(): CheckEvent[]
  stop(): Promise<void>
}

/** Setup, agent processes and the Assistant with the rule-based model. */
export async function startDeployment(name: string, options: { trust: boolean; ports: Ports }): Promise<Running> {
  setLogLevel(LogLevel.ERROR)
  const dataDir = mkdtempSync(path.join(tmpdir(), `end-to-end-${name}-`))
  const log = new EventLog({ dir: path.join(EXAMPLE_ROOT, 'events'), name: `test-${name}`, quiet: true })
  const world = await setupWorld({ dataDir, ports: options.ports, log })
  let agents: AgentProcess[] = []
  try {
    agents = await startAgents({ world, trust: options.trust, eventsFile: log.file, runId: log.runId })
    const assistant = await openAssistant(world, { trust: options.trust, model: new RuleBasedModel(), log })
    return {
      world,
      agents,
      assistant,
      log,
      events: () => readEvents(log.file, log.runId),
      async stop() {
        await assistant.close()
        await stopAgents(agents)
        await world.stop()
        rmSync(dataDir, { recursive: true, force: true })
      },
    }
  } catch (e) {
    await stopAgents(agents)
    await world.stop()
    rmSync(dataDir, { recursive: true, force: true })
    throw e
  }
}

/** The last event of `check` about `holder`, e.g. `selection` about ITA's DID. */
export function lastEvent(events: readonly CheckEvent[], check: string, holder: string): CheckEvent | undefined {
  return events.filter((e) => e.check.startsWith(`${check} (`) && e.holder === holder).at(-1)
}

/** Sends A2A params with the A2A SDK client, with or without the SSI extension, and returns the reply or the error. */
export async function sendA2a(
  card: Parameters<ClientFactory['createFromAgentCard']>[0],
  params: MessageSendParams,
  options: { extension?: boolean } = {},
): Promise<{ reply?: unknown; error?: string }> {
  const factory = options.extension === false ? new ClientFactory() : ssiClientFactory()
  const client = await factory.createFromAgentCard(card)
  try {
    return { reply: await client.sendMessage(params) }
  } catch (e) {
    return { error: (e as Error).message }
  }
}
