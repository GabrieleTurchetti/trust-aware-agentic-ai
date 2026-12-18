/**
 * What `trip:run` and `trip:baseline` share: their options, the chain they
 * run on, and the error messages.
 */
import { existsSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { type LocalChain, startLocalChain } from 'trust-aware-agentic-ai'
import { parseLlmChoice } from '../assistant/models.js'
import { setupWorld } from '../issuers/setup.js'
import { parseLevelChange } from '../wallet/cli.js'
import { DEFAULT_DATA_DIR, type Deployment, EXAMPLE_ROOT, readDeployment } from '../world/deployment.js'
import { consoleNarrator } from './narrative.js'
import { runTrip, type TripOutcome } from './trip.js'

/** Port of the temporary chain of `--standalone`. */
export const STANDALONE_CHAIN_PORT = 8579

/** Alice's answers of `--answer`, as `field=answer`, e.g. `hotel.cap=450`. */
export function parseAnswers(texts: readonly string[]): Record<string, string> {
  const answers: Record<string, string> = {}
  for (const text of texts) {
    const at = text.indexOf('=')
    if (at <= 0) throw new Error(`--answer ${text}: expected a field and an answer, e.g. hotel.cap=450`)
    answers[text.slice(0, at).trim()] = text.slice(at + 1).trim()
  }
  return answers
}

/** Reads Alice's answer to a question in the terminal; `undefined` at the end of the input. */
async function askInTerminal(): Promise<string | undefined> {
  // One reader per question, closed before the wallet, started later, reads the same terminal.
  const rl = createInterface({ input: process.stdin })
  const lines = rl[Symbol.asyncIterator]()
  process.stdout.write('  Alice: ')
  try {
    const line = await lines.next()
    return line.done ? undefined : String(line.value).trim()
  } finally {
    rl.close()
  }
}

/**
 * Runs the trip from the command line:
 *
 *   --yes                     approve Alice's mandate without asking (trip:run), confirming the warnings of --level
 *   --request <text>          Alice's request (default the scenario's, ALICE_REQUEST in world/cast.ts)
 *   --answer <field>=<value>  Alice's answer to a question of the assistant, e.g. hotel.cap=450 (repeatable)
 *   --level <part>=<level>    a change of level Alice makes in her wallet before signing, e.g. hotel=medium (repeatable)
 *   --llm <model>             rule-based (default) or gemini (GOOGLE_API_KEY in .env)
 *   --data <folder>           the deployment of trip:setup (default data/)
 *   --standalone              a temporary chain and world, set up here and removed at the end
 *
 * Without --yes, Alice answers in the terminal the questions no --answer
 * covers; with it, such a question stops the trip.
 */
export async function tripCommand(trust: boolean): Promise<TripOutcome> {
  const { values } = parseArgs({
    options: {
      yes: { type: 'boolean', default: false },
      request: { type: 'string' },
      answer: { type: 'string', multiple: true, default: [] },
      level: { type: 'string', multiple: true, default: [] },
      llm: { type: 'string' },
      data: { type: 'string' },
      standalone: { type: 'boolean', default: false },
    },
  })
  const answers = parseAnswers(values.answer)
  const levels = values.level.map((text) => {
    const change = parseLevelChange(text)
    if (!change) throw new Error(`--level ${text}: expected a part and a level, e.g. hotel=medium`)
    return change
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
    return await runTrip({
      deployment,
      trust,
      llm,
      yes: values.yes,
      ...(values.request !== undefined ? { request: values.request } : {}),
      answers,
      levels,
      ...(values.yes ? {} : { ask: askInTerminal }),
      narrator: consoleNarrator(deployment),
    })
  } finally {
    await chain?.stop()
    if (temporary) rmSync(temporary, { recursive: true, force: true })
  }
}
