/**
 * What `trip:run` and `trip:baseline` share: their options, the chain they
 * run on, and the error messages.
 */
import { existsSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { type LocalChain, startLocalChain } from 'trust-aware-agentic-ai'
import { parseLlmChoice } from '../assistant/models.js'
import { setupWorld } from '../issuers/setup.js'
import { DEFAULT_DATA_DIR, type Deployment, EXAMPLE_ROOT, readDeployment } from '../world/deployment.js'
import { consoleNarrator } from './narrative.js'
import { runTrip, type TripOutcome } from './trip.js'

/** Port of the temporary chain of `--standalone`. */
export const STANDALONE_CHAIN_PORT = 8579

/**
 * Runs the trip from the command line:
 *
 *   --yes                  approve Alice's mandate without asking (trip:run)
 *   --llm <model>          rule-based (default) or gemini (GOOGLE_API_KEY in .env)
 *   --data <folder>        the deployment of trip:setup (default data/)
 *   --standalone           a temporary chain and world, set up here and removed at the end
 */
export async function tripCommand(trust: boolean): Promise<TripOutcome> {
  const { values } = parseArgs({
    options: {
      yes: { type: 'boolean', default: false },
      llm: { type: 'string' },
      data: { type: 'string' },
      standalone: { type: 'boolean', default: false },
    },
  })
  const llm = parseLlmChoice(values.llm)
  if (llm === 'gemini' && existsSync(path.join(EXAMPLE_ROOT, '.env'))) process.loadEnvFile(path.join(EXAMPLE_ROOT, '.env'))
  let chain: LocalChain | undefined
  let temporary: string | undefined
  try {
    let deployment: Deployment
    if (values.standalone) {
      chain = await startLocalChain({ port: STANDALONE_CHAIN_PORT })
      temporary = mkdtempSync(path.join(tmpdir(), 'trip-planner-'))
      console.log(`Temporary chain at ${chain.rpcUrl}, world in ${temporary}`)
      deployment = (await setupWorld({ rpcUrl: chain.rpcUrl, dataDir: temporary })).deployment
    } else {
      deployment = readDeployment(values.data ? path.resolve(values.data) : DEFAULT_DATA_DIR)
    }
    return await runTrip({ deployment, trust, llm, yes: values.yes, narrator: consoleNarrator(deployment) })
  } finally {
    await chain?.stop()
    if (temporary) rmSync(temporary, { recursive: true, force: true })
  }
}
