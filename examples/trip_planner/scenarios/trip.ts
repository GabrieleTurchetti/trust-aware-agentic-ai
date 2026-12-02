/**
 * Alice's trip, from her request to the anchored log, for `trip:run`,
 * `trip:baseline` and the tests:
 *
 * 1. the isolated extraction turns her words into the fields of her mandate;
 * 2. her wallet shows the mandate and signs D0 (with the trust layer);
 * 3. the AI Assistant verifies D0, then its model drives the planner through
 *    its tools: discovery, verification and scores, signed offers, D1s,
 *    bookings, the currency quote;
 * 4. the conversations are closed, the task root co-signed and anchored.
 *
 * The agents run as processes of their own (the demo) or in this process
 * (the tests); the issuers' web serves the lists of endorsements.
 */
import type { BaseLlm } from '@google/adk'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import path from 'node:path'
import {
  createStatusChecker,
  formatMoney,
  type Money,
  randomTaskId,
  recordEntry,
  TaskLog,
  verifyMandate,
} from 'trust-aware-agentic-ai'
import { SsiClient } from 'trust-aware-agentic-ai/adk'
import { createAssistant, InjectedPlannerModel, RuleBasedPlannerModel, runAssistant, type ToolCall } from '../assistant/assistant.js'
import { extractMandate, type MandateProposal, mandateRequestFrom, RuleBasedExtractionModel } from '../assistant/extract.js'
import { geminiFromEnv, type LlmChoice } from '../assistant/models.js'
import { type FinishOutcome, type MandateInfo, type Narrator, TripPlanner } from '../assistant/planner.js'
import { assistantBehaviour, assistantWebOfTrust } from '../assistant/policy.js'
import { launchAgents, stopAgents } from '../agents/launcher.js'
import type { RunningAgent } from '../agents/server.js'
import { serveIssuersWeb } from '../issuers/web.js'
import { type MandateRequest, signMandate } from '../wallet/mandate.js'
import { DECLINED_EXIT_CODE } from '../wallet/cli.js'
import { openWorldActor } from '../world/actors.js'
import { type Action, type Service } from '../world/actions.js'
import { ALICE_REQUEST, type AgentId, nameOfDid } from '../world/cast.js'
import { type Deployment, EXAMPLE_ROOT } from '../world/deployment.js'

export interface TripOptions {
  deployment: Deployment
  /** With the SSI trust layer (`trip:run`) or without it (`trip:baseline`). */
  trust: boolean
  narrator: Narrator
  /** The language model (default `rule-based`). */
  llm?: LlmChoice
  /** Alice's request (default the scenario's). */
  request?: string
  /** `process` (default): the wallet runs as its own process and asks Alice; `in-process`: it signs here, approved. */
  wallet?: 'process' | 'in-process'
  /** Approve the mandate without asking (the wallet's `--yes`). */
  yes?: boolean
  /** `process` (default), `in-process`, or `running` when the agents and the issuers' web are already started. */
  agents?: 'process' | 'in-process' | 'running'
  /** Time the agents have to co-sign the task root. */
  cosignDeadlineMs?: number
}

export interface TripOutcome {
  trust: boolean
  taskId: string
  proposal: MandateProposal
  mandate?: { jwt: string; hash: string }
  /** The model's tool calls, in order, and its answer to Alice. */
  calls: ToolCall[]
  answer: string
  decisions: Partial<Record<AgentId, { accepted: boolean; reason: string; score?: number }>>
  /** The budget of each service of the mandate. */
  budgets: Partial<Record<Service, Money>>
  delegations: Array<{ agent: AgentId; action: Action; budget: Money; hash: string }>
  bookings: Array<{ service: Service; agent: AgentId; offerId: string; bookingRef: string; price: Money }>
  total: Money
  conversion?: { amount: Money; converted: Money }
  refusals: Array<{ tool: string; reason: string }>
  /** Every request to an agent, with its round trip. */
  requests: Array<{ agent: AgentId; step: string; durationMs: number }>
  /** The time to verify each candidate: its Agent Card, then its presentation (challenge round trip included). */
  verifications: Array<{ agent: AgentId; cardMs: number; presentationMs: number }>
  finish?: FinishOutcome
  /** A2A messages the assistant sent. */
  messages: number
  durationMs: number
}

/** Alice declined to sign her mandate: nothing was booked. */
export class MandateDeclinedError extends Error {
  constructor() {
    super('Alice declined to sign the mandate: nothing was booked')
    this.name = 'MandateDeclinedError'
  }
}

function models(llm: LlmChoice): { extraction: BaseLlm; planner: BaseLlm; label: string } {
  if (llm === 'gemini') {
    const gemini = geminiFromEnv()
    return { extraction: gemini, planner: gemini, label: `${gemini.model} (Gemini API)` }
  }
  if (llm === 'injected') {
    return { extraction: new RuleBasedExtractionModel(), planner: new InjectedPlannerModel(), label: 'a stand-in taken over by a prompt injection' }
  }
  return { extraction: new RuleBasedExtractionModel(), planner: new RuleBasedPlannerModel(), label: 'rule-based stand-ins (no LLM)' }
}

/** Runs the wallet as its own process, as Alice would; resolves with the signed mandate. */
async function walletProcess(deployment: Deployment, request: MandateRequest, folder: string, yes: boolean): Promise<string> {
  mkdirSync(folder, { recursive: true })
  const requestFile = path.join(folder, 'mandate-request.json')
  const outFile = path.join(folder, 'mandate.json')
  writeFileSync(requestFile, JSON.stringify(request, null, 2) + '\n')
  const args = ['--import', 'tsx', 'wallet/cli.ts', 'sign', '--request', requestFile, '--out', outFile, '--data', deployment.dataDir]
  if (yes) args.push('--yes')
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: EXAMPLE_ROOT, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', resolve)
  })
  if (code === DECLINED_EXIT_CODE) throw new MandateDeclinedError()
  if (code !== 0) throw new Error(`the wallet failed (exit code ${code})`)
  return (JSON.parse(readFileSync(outFile, 'utf8')) as { jwt: string }).jwt
}

export async function runTrip(options: TripOptions): Promise<TripOutcome> {
  const start = performance.now()
  const { deployment, narrator, trust } = options
  const { step, heading } = narrator
  const name = (did: string | undefined) => nameOfDid(deployment.dids, did)
  const llm = options.llm ?? 'rule-based'
  const model = models(llm)
  const request = options.request ?? ALICE_REQUEST
  const taskId = randomTaskId()

  heading(trust ? "Alice's trip, with the trust layer" : "Alice's trip, without the trust layer (baseline)")
  step(`Alice: "${request}"`)
  step(`Language model: ${model.label}`)

  const web = trust && options.agents !== 'running' ? await serveIssuersWeb({ dataDir: deployment.dataDir, port: deployment.issuersWebPort }) : undefined
  let agents: RunningAgent[] = []
  const assistant = await openWorldActor(deployment, 'assistant')
  try {
    if (options.agents !== 'running') {
      agents = await launchAgents({
        deployment,
        trust,
        mode: options.agents === 'in-process' ? 'in-process' : 'process',
        onLine: (agent, line) => step(`    [${agent}] ${line}`),
      })
      step(`${agents.length} agents started${trust ? ', with the SSI extension enforced' : ', without the trust layer'}`)
    }

    // 1. The isolated extraction.
    heading("Alice's words → the fields of her mandate (isolated model, no tools, her message only)")
    const extraction = await extractMandate(model.extraction, request)
    step(`The model proposes: ${extraction.raw}`)
    if (!extraction.proposal) throw new Error(`the code refuses the proposal: ${extraction.errors.join('; ')}`)
    const proposal = extraction.proposal
    step('The code checks every field ✓; the traveller (Alice), the trust thresholds and the validity come from her profile and policy')
    const mandateRequest = mandateRequestFrom(proposal, { delegate: assistant.identifier.did })

    // 2. The mandate.
    const statusChecker = createStatusChecker({ provider: assistant.actor.provider, chainId: deployment.network.chainId })
    let mandate: MandateInfo
    let signed: { jwt: string; hash: string } | undefined
    if (trust) {
      heading("Alice's wallet")
      let jwt: string
      if (options.wallet === 'in-process') {
        const alice = await openWorldActor(deployment, 'alice')
        try {
          const outcome = await signMandate(alice, deployment, mandateRequest, {
            nameOf: name,
            confirm: async (lines) => {
              for (const line of lines) step(line)
              step(options.yes === false ? 'Declined.' : 'Approved.')
              return options.yes !== false
            },
          })
          if (!outcome.signed) throw outcome.reason === 'declined' ? new MandateDeclinedError() : new Error(outcome.reason)
          jwt = outcome.jwt
        } finally {
          await alice.actor.close()
        }
      } else {
        jwt = await walletProcess(deployment, mandateRequest, path.join(deployment.dataDir, 'runs', taskId.slice(2, 14)), options.yes ?? false)
      }
      const verified = await verifyMandate(assistant.actor, jwt, { delegate: assistant.identifier.did, statusChecker })
      if (!verified.ok) throw new Error(`the mandate does not verify: ${verified.reason}`)
      const d0 = verified.chain![0]!
      signed = { jwt, hash: d0.hash }
      step(`The AI Assistant verifies D0: signed by Alice, the principal, addressed to it, valid until ${new Date(d0.expiresAt).toISOString().slice(0, 16)} UTC, not revoked ✓`)
      mandate = { delegation: d0, actions: d0.actions as Action[], constraints: d0.constraints as MandateInfo['constraints'], expiresAt: d0.expiresAt }
    } else {
      heading('No mandate')
      step('Without the trust layer nothing is signed: the assistant keeps the fields to itself')
      mandate = { actions: mandateRequest.actions, constraints: mandateRequest.constraints, expiresAt: Date.now() + mandateRequest.validityDays * 86_400_000 }
    }

    // 3. The assistant.
    const taskLog = new TaskLog({ dir: path.join(deployment.dataDir, 'logs', 'assistant') })
    const client = new SsiClient({ actor: assistant.actor, identifier: assistant.identifier, trust, statusChecker, taskLog })
    if (trust) {
      const entry = await recordEntry(assistant.actor, assistant.identifier, taskLog, { taskId, step: 'mandate', payload: { mandate: signed!.jwt } })
      step(`Task ${taskId}: the mandate is the first leaf of the task log (${entry.hash.slice(0, 18)}…)`)
    }
    const planner = new TripPlanner({
      deployment,
      assistant,
      client,
      trust,
      mandate,
      taskId,
      narrator,
      ...(trust ? { web: assistantWebOfTrust(assistant.actor, deployment), behaviour: assistantBehaviour(assistant.actor, deployment) } : {}),
      ...(options.cosignDeadlineMs !== undefined ? { cosignDeadlineMs: options.cosignDeadlineMs } : {}),
    })
    const agent = createAssistant(planner, model.planner)
    const { answer, calls } = await runAssistant(agent, `Alice asked: "${request}". Her mandate is signed: book the trip.`, (call) =>
      step(`The model calls ${call.name}(${Object.keys(call.args).length > 0 ? JSON.stringify(call.args) : ''})`),
    )
    heading('The AI Assistant to Alice')
    step(answer)

    const idOf = (did: string) => (Object.entries(deployment.dids).find(([, d]) => d === did)?.[0] ?? did) as AgentId
    const outcome: TripOutcome = {
      trust,
      taskId,
      proposal,
      ...(signed ? { mandate: signed } : {}),
      calls,
      answer,
      decisions: Object.fromEntries(
        planner.decisions.map((d) => [idOf(d.did), { accepted: d.accepted, reason: d.reason, ...(d.score !== undefined ? { score: d.score } : {}) }]),
      ),
      budgets: Object.fromEntries(planner.services.map((s) => [s, planner.budgetOf(s)])),
      delegations: planner.delegations.map((d) => ({ agent: idOf(d.target.did), action: d.target.action, budget: d.budget, hash: d.hash })),
      bookings: planner.bookings.map((b) => ({
        service: b.service,
        agent: idOf(b.did),
        offerId: b.confirmation.offerId,
        bookingRef: b.confirmation.bookingRef,
        price: b.confirmation.price,
      })),
      total: planner.total,
      ...(planner.conversion ? { conversion: { amount: planner.conversion.amount, converted: planner.conversion.converted } } : {}),
      refusals: planner.refusals,
      requests: planner.requests.map((r) => ({ agent: idOf(r.did), step: r.step, durationMs: r.durationMs })),
      verifications: planner.decisions.map((d) => ({ agent: idOf(d.did), cardMs: d.cardMs ?? 0, presentationMs: d.presentationMs ?? 0 })),
      ...(planner.finished ? { finish: planner.finished } : {}),
      messages: planner.messages,
      durationMs: Math.round(performance.now() - start),
    }
    heading('Summary')
    for (const b of outcome.bookings) step(`${b.service.padEnd(7)} ${name(deployment.dids[b.agent]).padEnd(26)} ${b.offerId.padEnd(22)} ${formatMoney(b.price)}`)
    step(`Total ${formatMoney(outcome.total)} of ${formatMoney(mandate.constraints.maxAmount as Money)}${outcome.conversion ? ` (${formatMoney(outcome.conversion.converted)})` : ''}`)
    if (outcome.finish?.root) {
      step(`Task root ${outcome.finish.root}, co-signed by ${outcome.finish.cosigned.length} agents, anchored in block ${outcome.finish.anchor?.blockNumber}`)
    }
    step(`${outcome.messages} A2A messages from the assistant, ${(outcome.durationMs / 1000).toFixed(1)} s`)
    return outcome
  } finally {
    await stopAgents(agents)
    await assistant.actor.close()
    await web?.close()
  }
}
