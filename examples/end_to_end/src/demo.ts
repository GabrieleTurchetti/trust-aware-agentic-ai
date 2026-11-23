/**
 * The demo: Alice's business trip, booked by agents that verify each other
 * through the SSI trust extension (milestone 1: README phases 0, 1 and 3,
 * without the Web of Trust).
 *
 *   npm run demo                               the Assistant uses Gemini (GOOGLE_API_KEY in .env)
 *   npm run demo -- --deterministic            the Assistant uses the rule-based model: no LLM, no key
 *   npm run demo -- --no-trust                 the same agents without any SSI check (baseline)
 *   npm run demo -- "<request>"                another request from Alice
 *
 * It starts a local chain and the five agent processes, runs the scenario,
 * prints each step and writes every check to events/<run>.jsonl, then stops
 * everything.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type BaseLlm, LogLevel, setLogLevel } from '@google/adk'
import { EventLog, readEvents, summarizeEvents } from 'trust-aware-agentic-ai'
import { AssistantError } from './assistant.js'
import { DEMO_PORTS } from './cast.js'
import { geminiFromEnv, MissingApiKeyError, RuleBasedModel } from './models.js'
import { runScenario } from './scenario.js'
import { formatOffer } from './trip.js'

const EXAMPLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const args = process.argv.slice(2)
const deterministic = args.includes('--deterministic')
const trust = !args.includes('--no-trust')
const request = args.filter((a) => !a.startsWith('--')).join(' ').trim() || undefined

// Variables already set in the environment win over those in .env.
const envFile = path.join(EXAMPLE_ROOT, '.env')
if (existsSync(envFile)) process.loadEnvFile(envFile)

let model: BaseLlm
try {
  model = deterministic ? new RuleBasedModel() : geminiFromEnv()
} catch (e) {
  if (!(e instanceof MissingApiKeyError)) throw e
  console.error(`\n${e.message}\n`)
  process.exit(1)
}

// ADK logs at INFO level by default; its warnings and errors are enough here.
setLogLevel(LogLevel.WARN)

// On Ctrl+C or kill, exit through process.exit: the launcher then stops the agents.
process.once('SIGINT', () => process.exit(130))
process.once('SIGTERM', () => process.exit(143))

const log = new EventLog({ dir: path.join(EXAMPLE_ROOT, 'events'), name: trust ? 'demo' : 'demo-no-trust' })
const printer = {
  heading: (title: string) => console.log(`\n=== ${title} ===\n`),
  step: (line: string) => console.log(line),
}

let exitCode = 1
try {
  const result = await runScenario({
    trust,
    model,
    ...(request ? { request } : {}),
    ports: DEMO_PORTS,
    dataDir: path.join(EXAMPLE_ROOT, 'data'),
    log,
    printer,
    onAgentOutput: (name, line) => console.log(`  [${name}] ${line}`),
  })
  const itinerary = result.outcome?.itinerary
  console.log()
  if (itinerary) {
    console.log(`Itinerary from ${result.outcome?.booking?.name}:`)
    console.log(`  flight: ${itinerary.flight ? formatOffer(itinerary.flight) : 'none'}`)
    console.log(`  hotel:  ${itinerary.hotel ? formatOffer(itinerary.hotel) : 'none'}`)
    console.log(`  total:  €${itinerary.total}${itinerary.withinBudget ? ', within budget' : ` (${itinerary.note})`}`)
  } else {
    console.log(`No itinerary: ${result.outcome?.error ?? 'the model did not call book_trip; rephrase the request or use --deterministic'}`)
  }
  const falseAccepts = result.expectations.filter((e) => !e.pass && e.decision?.accepted)
  if (!trust && falseAccepts.length > 0) {
    console.log(
      `\nWithout the trust layer, Booking accepted ${falseAccepts.length} agents that the trust policies reject: ` +
        falseAccepts.map((e) => `${e.name} (${e.expected.reason})`).join(', ') + '.',
    )
  }
  // The baseline is expected to accept the agents the trust policies reject.
  exitCode = itinerary && (!trust || result.expectations.every((e) => e.pass)) ? 0 : 1
} catch (e) {
  if (e instanceof AssistantError) {
    console.error(`\nThe model failed: ${e.message}`)
    console.error('Try again later, set another model in GEMINI_MODEL, or run without an LLM: npm run demo -- --deterministic')
  } else {
    console.error(e)
  }
}
log.printSummary(summarizeEvents(readEvents(log.file, log.runId)))
process.exitCode = exitCode
