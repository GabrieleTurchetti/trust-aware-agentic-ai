/**
 * Starts and stops the agent processes, so that the demo and the tests need a
 * single command. The processes talk to each other and to the Assistant only
 * over A2A (HTTP on localhost), and to the chain over JSON-RPC.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { agentCardUrl } from 'trust-aware-agentic-ai'
import { AGENTS, agentUrl, SERVER_AGENTS, type ServerAgentId } from './cast.js'
import type { World } from './setup.js'

const EXAMPLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = path.join(EXAMPLE_ROOT, 'src', 'agent.ts')
const READY_TIMEOUT_MS = 30_000

export interface AgentProcess {
  id: ServerAgentId
  name: string
  /** Base URL of the agent. */
  url: string
  stop(): Promise<void>
}

export interface StartAgentsOptions {
  world: World
  /** Run the agents with the SSI extension enforced (default) or without the trust layer. */
  trust: boolean
  /** The run's JSONL event log, shared by all processes. */
  eventsFile: string
  runId: string
  /** Receives each line an agent prints; ignored by default. */
  onOutput?: (name: string, line: string) => void
  ids?: readonly ServerAgentId[]
}

/** Starts one agent and resolves once its Agent Card is served. */
export async function startAgent(id: ServerAgentId, options: StartAgentsOptions): Promise<AgentProcess> {
  const { world } = options
  const name = AGENTS[id].name
  const url = agentUrl(world.deployment, id)
  // No LLM runs in these processes: they do not get the API keys.
  const { GOOGLE_API_KEY: _key, GEMINI_API_KEY: _gemini, GOOGLE_GENAI_API_KEY: _genai, ...env } = process.env
  const args = ['--import', 'tsx', ENTRY, id, '--deployment', world.deploymentFile, '--events', options.eventsFile, '--run-id', options.runId]
  if (!options.trust) args.push('--no-trust')
  const child = spawn(process.execPath, args, {
    cwd: EXAMPLE_ROOT,
    env: { ...env, AGENT_SECRET_KEY: world.secrets[id] },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output: string[] = []
  for (const stream of [child.stdout!, child.stderr!]) {
    createInterface({ input: stream }).on('line', (line) => {
      output.push(line)
      if (output.length > 50) output.shift()
      options.onOutput?.(name, line)
    })
  }
  // Never leave an agent running if this process exits without stopping it.
  const killOnExit = () => child.kill('SIGKILL')
  process.once('exit', killOnExit)
  const stop = async () => {
    process.removeListener('exit', killOnExit)
    await terminate(child)
  }
  try {
    await waitForAgentCard(agentCardUrl(url), child, output)
  } catch (e) {
    await stop()
    throw e
  }
  return { id, name, url, stop }
}

/** Starts the agents in parallel; if one fails, stops those already started. */
export async function startAgents(options: StartAgentsOptions): Promise<AgentProcess[]> {
  const results = await Promise.allSettled((options.ids ?? SERVER_AGENTS).map((id) => startAgent(id, options)))
  const started = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) {
    await stopAgents(started)
    throw failed.reason
  }
  return started
}

export async function stopAgents(agents: readonly AgentProcess[]): Promise<void> {
  await Promise.all(agents.map((agent) => agent.stop()))
}

async function waitForAgentCard(url: string, child: ChildProcess, output: string[]): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the agent serving ${url} exited with code ${child.exitCode}:\n${output.join('\n')}`)
    try {
      if ((await fetch(url)).ok) return
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`no Agent Card at ${url} within ${READY_TIMEOUT_MS / 1000} s:\n${output.join('\n')}`)
}

function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.kill('SIGTERM')
  })
}
