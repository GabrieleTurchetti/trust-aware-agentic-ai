/**
 * The scenario, piece by piece, for the demo and the tests: the setup (phase
 * 0), the agent processes, the Assistant (phases 1 and 3) and the comparison
 * of the decisions with the expected ones.
 */
import type { BaseLlm } from '@google/adk'
import {
  type Actor,
  type CheckEvent,
  crawlRegistry,
  createStatusChecker,
  type DiscoveryIndex,
  type EventLog,
  type IIdentifier,
  readEvents,
} from 'trust-aware-agentic-ai'
import { SsiClient } from 'trust-aware-agentic-ai/adk'
import { type Assistant, type BookTripOutcome, createAssistant, runAssistant } from './assistant.js'
import { AGENTS, type Deployment, EXPECTED, type Ports, SERVER_AGENTS, type ServerAgentId, trustedIssuerDids } from './cast.js'
import { type AgentProcess, startAgents, stopAgents } from './launcher.js'
import { openActor, setupWorld, type World } from './setup.js'
import { ALICE_REQUEST } from './trip.js'

export interface Printer {
  heading(title: string): void
  step(line: string): void
}

export const silentPrinter: Printer = { heading: () => {}, step: () => {} }

export interface AssistantRuntime {
  actor: Actor
  identifier: IIdentifier
  client: SsiClient
  /** The Assistant's local discovery index, built on first use. */
  discover: () => Promise<DiscoveryIndex>
  assistant: Assistant
  close(): Promise<void>
}

/** Opens the Assistant in this process, with its own keys, SSI client and discovery index. */
export async function openAssistant(
  world: World,
  options: { trust: boolean; model: BaseLlm; log: EventLog; printer?: Printer },
): Promise<AssistantRuntime> {
  const { deployment } = world
  const step = options.printer?.step ?? (() => {})
  const { actor, identifier } = await openActor(deployment, 'assistant', world.secrets.assistant)
  const client = new SsiClient({
    actor,
    identifier,
    trust: options.trust,
    statusChecker: createStatusChecker({ provider: actor.provider, chainId: deployment.network.chainId }),
    onCheck: (check) =>
      options.log.record({ phase: 'phase 1', check: `${check.check} (${check.name})`, verifier: identifier.did, holder: check.did, result: check.result }),
  })
  let index: Promise<DiscoveryIndex> | undefined
  const discover = () =>
    (index ??= crawlRegistry(actor).then(
      ({ index, identities, skipped }) => {
        step(`The Assistant's local index, built from the registry: ${identities.length} DIDs with an Agent Card, ${index.size} indexed`)
        for (const skill of index.skills) step(`  ${skill}: ${index.lookup(skill).map((e) => e.name).join(', ')}`)
        for (const s of skipped) step(`  skipped ${s.identity}: ${s.reason}`)
        return index
      },
      (e: unknown) => {
        index = undefined
        throw e
      },
    ))
  const assistant = createAssistant({
    model: options.model,
    client,
    discover,
    trustedIssuers: trustedIssuerDids(deployment, 'assistant'),
    traveller: 'Alice',
    step,
    onDecision: (agent) =>
      options.log.record({
        phase: 'phase 1',
        check: `selection (${agent.name})`,
        verifier: identifier.did,
        holder: agent.did,
        result: { ok: agent.accepted, reason: agent.reason, durationMs: agent.durationMs },
      }),
  })
  return { actor, identifier, client, discover, assistant, close: () => actor.close() }
}

export interface Expectation {
  id: ServerAgentId
  name: string
  expected: { outcome: 'accepted' | 'rejected'; reason: string }
  /** The decision found in the event log, if the agent was considered. */
  decision?: { accepted: boolean; reason: string; verifier: string }
  /** The decision agrees with the expected outcome. */
  pass: boolean
}

/**
 * Compares the decisions of the run, read from the event log (whichever
 * process wrote them), with the expected outcomes of the scenario, and records
 * one `expected outcome` event per candidate. Without the trust layer the
 * expectations stay those of the trust policies, so that the event log counts
 * the false accepts of the baseline.
 */
export function checkExpectations(log: EventLog, deployment: Deployment): Expectation[] {
  const events = readEvents(log.file, log.runId)
  return SERVER_AGENTS.map((id): Expectation => {
    const did = deployment.dids[id]
    const selection = events.filter((e: CheckEvent) => e.check.startsWith('selection (') && e.holder === did).at(-1)
    const expected = EXPECTED[id]
    const event = log.record({
      phase: 'outcome',
      check: `expected outcome (${AGENTS[id].name})`,
      verifier: selection?.verifier ?? 'scenario',
      holder: did,
      expected: expected.outcome,
      result: selection
        ? { ok: selection.ok, reason: selection.reason, durationMs: selection.durationMs, details: { expectedReason: expected.reason } }
        : { ok: false, reason: 'not considered', durationMs: 0, details: { expectedReason: expected.reason } },
    })
    return {
      id,
      name: AGENTS[id].name,
      expected,
      ...(selection ? { decision: { accepted: selection.ok, reason: selection.reason, verifier: selection.verifier } } : {}),
      pass: event.pass === true,
    }
  })
}

export interface ScenarioOptions {
  trust: boolean
  model: BaseLlm
  request?: string
  ports: Ports
  dataDir: string
  /** The run's event log: its file is shared with the agent processes. */
  log: EventLog
  printer?: Printer
  /** Receives each line an agent process prints. */
  onAgentOutput?: (name: string, line: string) => void
}

export interface ScenarioResult {
  answer: string
  outcome?: BookTripOutcome
  expectations: Expectation[]
  deployment: Deployment
}

/** The whole scenario: setup, agents, Alice's request, outcomes; then everything is stopped. */
export async function runScenario(options: ScenarioOptions): Promise<ScenarioResult> {
  const printer = options.printer ?? silentPrinter
  const request = options.request ?? ALICE_REQUEST
  printer.heading('Phase 0: setup')
  const world = await setupWorld({ dataDir: options.dataDir, ports: options.ports, log: options.log, step: printer.step })
  let agents: AgentProcess[] = []
  let runtime: AssistantRuntime | undefined
  try {
    printer.step(`Agents, each in its own process (${options.trust ? 'trust layer on' : 'trust layer off: no SSI check'}):`)
    agents = await startAgents({
      world,
      trust: options.trust,
      eventsFile: options.log.file,
      runId: options.log.runId,
      ...(options.onAgentOutput ? { onOutput: options.onAgentOutput } : {}),
    })
    // The agents print asynchronously: let their "listening" lines through.
    await new Promise((resolve) => setTimeout(resolve, 300))
    runtime = await openAssistant(world, { trust: options.trust, model: options.model, log: options.log, printer })
    await runtime.discover()

    printer.heading(`Phase 1: the Assistant finds ${options.trust ? 'and verifies Booking' : 'Booking (trust layer off: no checks)'}`)
    printer.step(`Alice: "${request}"`)
    printer.step(`Model: ${options.model.model === 'rule-based' ? 'rule-based (deterministic, no LLM)' : `${options.model.model} (Gemini API)`}`)
    const answer = await runAssistant(runtime.assistant.agent, request, printer.step)
    await new Promise((resolve) => setTimeout(resolve, 200))

    printer.heading('Result')
    const outcome = runtime.assistant.outcomes.at(-1)
    printer.step(`Assistant: ${answer || '(no answer)'}`)
    printer.heading('Outcomes')
    const expectations = checkExpectations(options.log, world.deployment)
    return { answer, ...(outcome ? { outcome } : {}), expectations, deployment: world.deployment }
  } finally {
    await runtime?.close()
    await stopAgents(agents)
    await world.stop()
  }
}
