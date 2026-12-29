/**
 * Entry point of one agent process. It runs until it receives SIGTERM or
 * SIGINT.
 *
 *   tsx agents/serve.ts <agent> [--data <folder>] [--no-trust]
 *
 * The launcher (agents/launcher.ts) starts the seven agents this way for
 * `npm run trip:run` and `npm run trip:baseline`. The process opens the
 * agent's own Veramo agent (its key and its credential) from the data folder
 * and serves it; it never sees another actor's key.
 */
import { LogLevel, setLogLevel } from '@google/adk'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { AGENT_IDS, type AgentId } from '../world/cast.js'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR, readDeployment } from '../world/deployment.js'
import { startAgentServer } from './server.js'

/** The line an agent prints once it serves its card. */
export const READY_LINE = 'ready'

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { data: { type: 'string' }, 'no-trust': { type: 'boolean', default: false } },
  })
  const id = positionals[0] as AgentId
  if (!AGENT_IDS.includes(id)) throw new Error(`usage: tsx agents/serve.ts <${AGENT_IDS.join('|')}> [--data <folder>] [--no-trust]`)
  // ADK logs at INFO level by default; its warnings and errors are enough here.
  setLogLevel(LogLevel.WARN)
  const deployment = readDeployment(values.data ? path.resolve(values.data) : DEFAULT_DATA_DIR)
  const agent = await startAgentServer(deployment, id, { trust: !values['no-trust'], log: (line) => console.log(line) })
  console.log(`${READY_LINE} ${agent.url}`)
  const stop = () => {
    agent.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}

if (isMain(import.meta.url)) runMain(main)
