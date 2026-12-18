/**
 * Starts and stops the eight agents, as processes of their own (the demo) or
 * in this process (the tests). Either way they talk to the AI Assistant only
 * over A2A (HTTP on localhost) and to the chain over JSON-RPC.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { agentCardUrl } from 'trust-aware-agentic-ai'
import { AGENT_IDS, AGENTS, type AgentId, agentBaseUrl } from '../world/cast.js'
import { type Deployment, EXAMPLE_ROOT } from '../world/deployment.js'
import { READY_LINE } from './serve.js'
import { type RunningAgent, startAgentServer } from './server.js'

const READY_TIMEOUT_MS = 30_000

export interface LaunchOptions {
  deployment: Deployment
  /** Enforce the SSI extension (default) or serve without the trust layer. */
  trust: boolean
  /** `process` (default): one process per agent; `in-process`: in this process. */
  mode?: 'process' | 'in-process'
  /** Receives each line an agent prints, with its name. */
  onLine?: (name: string, line: string) => void
  ids?: readonly AgentId[]
  /** For tests, in this process only: the agents that refuse every booking, with the reason. */
  failBookings?: Partial<Record<AgentId, string>>
}

/** Starts one agent process and resolves once its Agent Card is served. */
async function startAgentProcess(id: AgentId, options: LaunchOptions): Promise<RunningAgent> {
  const { deployment } = options
  const name = AGENTS[id].name
  const url = agentBaseUrl(deployment.agentPorts[id])
  // No language model runs in these processes: they do not get the API keys.
  const { GOOGLE_API_KEY: _key, GEMINI_API_KEY: _gemini, GOOGLE_GENAI_API_KEY: _genai, ...env } = process.env
  const args = ['--import', 'tsx', 'agents/serve.ts', id, '--data', deployment.dataDir]
  if (!options.trust) args.push('--no-trust')
  const child = spawn(process.execPath, args, { cwd: EXAMPLE_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const output: string[] = []
  for (const stream of [child.stdout!, child.stderr!]) {
    createInterface({ input: stream }).on('line', (line) => {
      output.push(line)
      if (output.length > 50) output.shift()
      if (!line.startsWith(READY_LINE)) options.onLine?.(name, line)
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
export async function launchAgents(options: LaunchOptions): Promise<RunningAgent[]> {
  const start = (id: AgentId) =>
    options.mode === 'in-process'
      ? startAgentServer(options.deployment, id, {
          trust: options.trust,
          ...(options.onLine ? { log: (line: string) => options.onLine!(AGENTS[id].name, line) } : {}),
          ...(options.failBookings?.[id] ? { failBookings: options.failBookings[id] } : {}),
        })
      : startAgentProcess(id, options)
  const results = await Promise.allSettled((options.ids ?? AGENT_IDS).map(start))
  const started = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) {
    await stopAgents(started)
    throw failed.reason
  }
  return started
}

export async function stopAgents(agents: readonly RunningAgent[]): Promise<void> {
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
