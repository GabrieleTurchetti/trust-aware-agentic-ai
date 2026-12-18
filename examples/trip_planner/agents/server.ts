/**
 * One agent served over A2A with the SSI extension: its own Veramo agent and
 * keys, its credential, its signed Agent Card with the schema of its action,
 * what it requires from callers and the arbiters it accepts, its status
 * checker, and its spending ledger, task log and bookings in the data
 * folder.
 */
import path from 'node:path'
import { createStatusChecker, SpendingLedger, TaskLog } from 'trust-aware-agentic-ai'
import { serveSsiAgent, type SsiAgentServer } from 'trust-aware-agentic-ai/adk'
import { openWorldActor } from '../world/actors.js'
import { actionSchemasOf, callerRequirements } from '../world/actions.js'
import { AGENTS, type AgentId } from '../world/cast.js'
import type { Deployment } from '../world/deployment.js'
import { TravelAgent } from './agent.js'
import { BookingStore } from './bookings.js'

export interface RunningAgent {
  id: AgentId
  name: string
  url: string
  stop(): Promise<void>
}

export interface AgentServerOptions {
  /** Enforce the SSI extension (default) or serve without the trust layer. */
  trust: boolean
  /** Receives one readable line per SSI message handled. */
  log?: (line: string) => void
  /** DIDs of the arbiters it accepts, instead of those of its profile (for tests). */
  acceptedArbiters?: string[]
  /** For tests: the agent refuses every booking, with this reason. */
  failBookings?: string
}

/** Where an agent keeps its task log, its spending ledger and its bookings. */
export function agentFiles(dataDir: string, id: AgentId) {
  return {
    taskLog: path.join(dataDir, 'logs', id),
    ledger: path.join(dataDir, 'ledgers', `${id}.json`),
    bookings: path.join(dataDir, 'bookings', `${id}.json`),
  }
}

/** Serves one agent in this process. */
export async function startAgentServer(deployment: Deployment, id: AgentId, options: AgentServerOptions): Promise<RunningAgent & { server: SsiAgentServer }> {
  const profile = AGENTS[id]
  const { actor, identifier } = await openWorldActor(deployment, id)
  try {
    const credentials = (await actor.agent.dataStoreORMGetVerifiableCredentials()).map((c) => c.verifiableCredential)
    const files = agentFiles(deployment.dataDir, id)
    const agent = new TravelAgent(profile, {
      did: identifier.did,
      bookings: new BookingStore(files.bookings),
      ...(options.failBookings ? { failBookings: options.failBookings } : {}),
    })
    const server = await serveSsiAgent(agent, {
      actor,
      identifier,
      card: {
        name: profile.name,
        description: profile.description,
        skills: [{ id: profile.skill, name: profile.skill, description: profile.description, tags: [profile.skill] }],
      },
      credentials,
      callerRequirements: callerRequirements(profile.skill),
      actions: actionSchemasOf(profile.skill),
      acceptedArbiters: options.acceptedArbiters ?? profile.acceptedArbiters.map((arbiter) => deployment.dids[arbiter]),
      statusChecker: createStatusChecker({ provider: actor.provider, chainId: deployment.network.chainId }),
      ledger: new SpendingLedger({ stateFile: files.ledger }),
      taskLog: new TaskLog({ dir: files.taskLog }),
      port: deployment.agentPorts[id],
      trust: options.trust,
      ...(options.log ? { log: options.log } : {}),
    })
    return {
      id,
      name: profile.name,
      url: server.url,
      server,
      stop: async () => {
        await server.close()
        await actor.close()
      },
    }
  } catch (e) {
    await actor.close()
    throw e
  }
}
