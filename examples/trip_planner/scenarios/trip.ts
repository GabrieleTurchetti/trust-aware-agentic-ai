/**
 * Alice's trip, from her request to the anchored log, for `trip:run`,
 * `trip:baseline` and the tests:
 *
 * 1. the isolated extraction turns her words into the facts of her mandate,
 *    before any external content is read; the code checks them, and asks
 *    Alice about whatever is missing or invalid;
 * 2. her wallet computes the level of risk of each booking, shows her the
 *    facts as sentences, applies the changes of level she makes, and signs
 *    D0: one root per part of the trip (with the trust layer);
 * 3. the AI Assistant verifies the roots, then its model drives the planner
 *    through its tools: discovery, verification and scores (quotes from 0.5,
 *    bookings from the bar of each part), signed offers, the plan and, when
 *    the rule asks for it, Alice's approval in her wallet (one D0′ per
 *    booking), the D1s, the bookings (refundable first, cancelled if one the
 *    trip needs fails), the currency quote;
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
import { createStatusChecker, formatMoney, type Money, randomTaskId, recordEntry, type RiskLevel, TaskLog } from 'trust-aware-agentic-ai'
import { SsiClient } from 'trust-aware-agentic-ai/adk'
import { createAssistant, InjectedPlannerModel, RuleBasedPlannerModel, runAssistant, type ToolCall } from '../assistant/assistant.js'
import {
  type AskedQuestion,
  extractMandate,
  type MandateProposal,
  mandateRequestFrom,
  type Question,
  resolveProposal,
  RuleBasedExtractionModel,
} from '../assistant/extract.js'
import { type MandateInfo, unsignedMandate, verifySignedMandate } from '../assistant/mandate.js'
import { geminiFromEnv, type LlmChoice } from '../assistant/models.js'
import { type FinishOutcome, type Narrator, type PlanStatus, TripPlanner } from '../assistant/planner.js'
import { assistantRulings, assistantWebOfTrust, mandateArbiters } from '../assistant/policy.js'
import { launchAgents, stopAgents } from '../agents/launcher.js'
import type { RunningAgent } from '../agents/server.js'
import { serveIssuersWeb } from '../issuers/web.js'
import { type ApprovalOutcome, approvePlan, type PlanRequest, type SignedApproval } from '../wallet/approval.js'
import { type LevelChange, type MandateRequest, type SignedMandate, signMandate } from '../wallet/mandate.js'
import { DECLINED_EXIT_CODE } from '../wallet/cli.js'
import { openWorldActor } from '../world/actors.js'
import { type Action, type Component, type Service } from '../world/actions.js'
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
  /** Approve the mandate without asking (the wallet's `--yes`), and confirm the warnings of `levels`. */
  yes?: boolean
  /** Alice's answers to the assistant's questions, by field, e.g. `{"hotel.cap": "450"}` (scripted runs). */
  answers?: Record<string, string>
  /** Asks Alice a question the scripted answers do not cover; without it, such a question stops the trip. */
  ask?: (question: Question, problem: string, retry?: string) => Promise<string | undefined>
  /** The changes of level Alice makes in her wallet before signing, in order (scripted runs). */
  levels?: LevelChange[]
  /** Alice declines the plan when her wallet asks her to approve it (the in-process wallet). */
  declinePlan?: boolean
  /** `process` (default), `in-process`, or `running` when the agents and the issuers' web are already started. */
  agents?: 'process' | 'in-process' | 'running'
  /** For tests, with the agents in this process: the agents that refuse every booking, with the reason. */
  failBookings?: Partial<Record<AgentId, string>>
  /** Time the agents have to co-sign the task root. */
  cosignDeadlineMs?: number
}

export interface TripOutcome {
  trust: boolean
  taskId: string
  proposal: MandateProposal
  /** The questions Alice answered before the mandate. */
  asked: AskedQuestion[]
  /** The roots Alice signed, one per part. */
  mandate?: Pick<SignedMandate, 'mandateId' | 'roots'>
  /** The level of risk of each part (a quote for the currency), and its bar. */
  levels: Partial<Record<Component, { level: RiskLevel | 'quote'; bar: number }>>
  /** The model's tool calls, in order, and its answer to Alice. */
  calls: ToolCall[]
  answer: string
  decisions: Partial<Record<AgentId, { accepted: boolean; reason: string; score?: number }>>
  /** The cap of each booking of the mandate. */
  budgets: Partial<Record<Service, Money>>
  /** The signed offers, and whether each could be booked. */
  offers: Array<{ service: Service; agent: AgentId; offerId: string; price: Money; refundable: boolean; bookable: boolean }>
  /** The plan the code accepted: its bookings, the parts left out, why Alice was asked to approve it, and where it stands. */
  plan?: {
    status: PlanStatus
    reason?: string
    bookings: Array<{ service: Service; agent: AgentId; offerId: string; price: Money; level?: RiskLevel }>
    dropped: Array<{ service: Service; reason: string }>
    reasons: string[]
  }
  /** Alice's approvals (D0′) of the plan, verified: each narrows the root of its part. */
  approvals: Array<{ component: Service; hash: string; narrows: string }>
  delegations: Array<{ agent: AgentId; action: Action; budget: Money; hash: string }>
  /** The bookings that stand, in the order they were made. */
  bookings: Array<{ service: Service; agent: AgentId; offerId: string; bookingRef: string; price: Money }>
  /** The bookings cancelled when the plan failed. */
  cancellations: Array<{ service: Service; agent: AgentId; bookingRef: string; refunded: Money }>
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
async function walletProcess(deployment: Deployment, request: MandateRequest, folder: string, yes: boolean, levels: readonly LevelChange[]): Promise<SignedMandate> {
  mkdirSync(folder, { recursive: true })
  const requestFile = path.join(folder, 'mandate-request.json')
  const outFile = path.join(folder, 'mandate.json')
  writeFileSync(requestFile, JSON.stringify(request, null, 2) + '\n')
  const args = ['--import', 'tsx', 'wallet/cli.ts', 'sign', '--request', requestFile, '--out', outFile, '--data', deployment.dataDir]
  for (const change of levels) args.push('--level', `${change.component}=${change.level}`)
  if (yes) args.push('--yes')
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: EXAMPLE_ROOT, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', resolve)
  })
  if (code === DECLINED_EXIT_CODE) throw new MandateDeclinedError()
  if (code !== 0) throw new Error(`the wallet failed (exit code ${code})`)
  return JSON.parse(readFileSync(outFile, 'utf8')) as SignedMandate
}

/** Asks Alice to approve a plan in her wallet, run as its own process; resolves with her approvals, or why there are none. */
async function walletApprovalProcess(deployment: Deployment, request: PlanRequest, folder: string, yes: boolean): Promise<ApprovalOutcome> {
  mkdirSync(folder, { recursive: true })
  const requestFile = path.join(folder, 'plan-request.json')
  const outFile = path.join(folder, 'approvals.json')
  writeFileSync(requestFile, JSON.stringify(request, null, 2) + '\n')
  const args = ['--import', 'tsx', 'wallet/cli.ts', 'approve', '--request', requestFile, '--out', outFile, '--data', deployment.dataDir]
  if (yes) args.push('--yes')
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: EXAMPLE_ROOT, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', resolve)
  })
  if (code === DECLINED_EXIT_CODE) return { approved: false, reason: 'declined' }
  if (code !== 0) return { approved: false, reason: `the wallet refused the plan (exit code ${code})` }
  return { approved: true, approvals: (JSON.parse(readFileSync(outFile, 'utf8')) as { approvals: SignedApproval[] }).approvals }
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
  /** Where the wallet process reads the requests of this run and writes its answers. */
  const runFolder = path.join(deployment.dataDir, 'runs', taskId.slice(2, 14))

  heading(trust ? "Alice's trip, with the trust layer" : "Alice's trip, without the trust layer (baseline)")
  step(`Alice: "${request}"`)
  step(`Language model: ${model.label}`)

  const web = trust && options.agents !== 'running' ? await serveIssuersWeb({ dataDir: deployment.dataDir, port: deployment.issuersWebPort }) : undefined
  let agents: RunningAgent[] = []
  const assistant = await openWorldActor(deployment, 'assistant')
  try {
    if (options.agents !== 'running') {
      if (options.failBookings && options.agents !== 'in-process') throw new Error('failBookings needs the agents in this process')
      agents = await launchAgents({
        deployment,
        trust,
        mode: options.agents === 'in-process' ? 'in-process' : 'process',
        onLine: (agent, line) => step(`    [${agent}] ${line}`),
        ...(options.failBookings ? { failBookings: options.failBookings } : {}),
      })
      step(`${agents.length} agents started${trust ? ', with the SSI extension enforced' : ', without the trust layer'}`)
    }

    // 1. The isolated extraction, before any external content is read.
    heading("Alice's words → the facts of her mandate (isolated model, no tools, her message only, before any external content)")
    const extraction = await extractMandate(model.extraction, request)
    step(`The model proposes: ${extraction.raw}`)
    for (const note of extraction.review.notes) step(`The code drops: ${note}`)
    const resolved = await resolveProposal(extraction.answer, async (question, problem, retry) => {
      step(`The code cannot accept ${question.field} (${problem}${retry ? `; the last answer: ${retry}` : ''}): it asks Alice`)
      step(`  AI Assistant: ${question.text}`)
      const answer = options.answers?.[question.field] ?? (await options.ask?.(question, problem, retry))
      if (answer !== undefined) step(`  Alice: ${answer}`)
      return answer
    })
    const proposal = resolved.proposal
    step(
      'The code checks every fact ✓; the traveller (Alice) comes from her profile, the validity from the assistant\'s rules; ' +
        'what the model left out takes the strict default (refundable, needed)',
    )
    const arbiters = mandateArbiters(deployment)
    step(`The arbiters of disputes come from the assistant's configuration: ${arbiters.map((a) => a.name).join(', ')}`)
    const mandateRequest = mandateRequestFrom(proposal, { delegate: assistant.identifier.did, arbiters })

    // 2. The mandate.
    const statusChecker = createStatusChecker({ provider: assistant.actor.provider, chainId: deployment.network.chainId })
    let mandate: MandateInfo
    let signed: SignedMandate | undefined
    if (trust) {
      heading("Alice's wallet")
      if (options.wallet === 'in-process') {
        const alice = await openWorldActor(deployment, 'alice')
        const levels = [...(options.levels ?? [])]
        try {
          const outcome = await signMandate(alice, deployment, mandateRequest, {
            nameOf: name,
            review: async ({ lines, notices }) => {
              for (const line of [...notices, ...lines]) step(line)
              if (options.yes === false) {
                step('Declined.')
                return 'decline'
              }
              const change = levels.shift()
              if (change) {
                step(`Alice changes the level of the ${change.component} to ${change.level}`)
                return change
              }
              step('Approved.')
              return 'sign'
            },
            confirmLowering: async (warning) => {
              for (const line of warning) step(line)
              step(options.yes === false ? 'Not confirmed.' : 'Alice confirms.')
              return options.yes !== false
            },
          })
          if (!outcome.signed) throw outcome.reason === 'declined' ? new MandateDeclinedError() : new Error(outcome.reason)
          signed = outcome
        } finally {
          await alice.actor.close()
        }
      } else {
        signed = await walletProcess(deployment, mandateRequest, runFolder, options.yes ?? false, options.levels ?? [])
      }
      const verified = await verifySignedMandate(assistant, signed, mandateRequest, { statusChecker })
      if (!verified.ok) throw new Error(`the mandate does not verify: ${verified.reason}`)
      mandate = verified.mandate
      step(
        `The AI Assistant verifies D0: ${signed.roots.length} roots (${signed.roots.map((r) => r.component).join(', ')}), signed by Alice, the principal, ` +
          `addressed to it, valid until ${new Date(mandate.expiresAt).toISOString().slice(0, 16)} UTC, not revoked, each the part it asked for, ` +
          `with the levels the rule gives its facts ✓`,
      )
    } else {
      heading('No mandate')
      step('Without the trust layer nothing is signed: the assistant keeps the facts to itself')
      mandate = unsignedMandate(mandateRequest)
    }
    for (const part of mandate.parts) {
      const risk = part.risk
      step(
        risk
          ? `  ${part.component}: ${risk.points.total} point${risk.points.total === 1 ? '' : 's'} → ${risk.computed}` +
              `${risk.override ? `, ${risk.level} after Alice's change` : ''}: bar ${part.bar}${part.required ? '' : ' (optional)'}`
          : `  ${part.component}: a quote: bar ${part.bar}${part.required ? '' : ' (optional)'}`,
      )
    }

    // 3. The assistant.
    const taskLog = new TaskLog({ dir: path.join(deployment.dataDir, 'logs', 'assistant') })
    const client = new SsiClient({ actor: assistant.actor, identifier: assistant.identifier, trust, statusChecker, taskLog })
    if (trust) {
      // One leaf per root: a dispute about one booking can reveal its root alone.
      const entries = []
      for (const root of signed!.roots) {
        entries.push(await recordEntry(assistant.actor, assistant.identifier, taskLog, { taskId, step: 'mandate', payload: { mandate: root.jwt, component: root.component } }))
      }
      step(`Task ${taskId}: the ${entries.length} roots of the mandate are the first leaves of the task log (${entries.map((e) => `${e.hash.slice(0, 10)}…`).join(', ')})`)
    }
    const web = trust ? assistantWebOfTrust(assistant.actor, deployment) : undefined
    // Alice's approval of a plan, when the rule asks for it: her wallet, in this process or as its own.
    const approve = async (plan: PlanRequest): Promise<ApprovalOutcome> => {
      heading("Alice's wallet: the plan")
      if (options.wallet !== 'in-process') return walletApprovalProcess(deployment, plan, runFolder, options.yes ?? false)
      const alice = await openWorldActor(deployment, 'alice')
      try {
        return await approvePlan(alice, deployment, plan, {
          nameOf: name,
          review: async ({ lines }) => {
            for (const line of lines) step(line)
            step(options.declinePlan ? 'Declined.' : 'Approved.')
            return !options.declinePlan
          },
        })
      } finally {
        await alice.actor.close()
      }
    }
    const planner = new TripPlanner({
      deployment,
      assistant,
      client,
      trust,
      mandate,
      taskId,
      narrator,
      ...(web ? { web, rulings: assistantRulings(assistant.actor, deployment, web), approve } : {}),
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
      asked: resolved.asked,
      ...(signed ? { mandate: { mandateId: signed.mandateId, roots: signed.roots } } : {}),
      levels: Object.fromEntries(mandate.parts.map((part) => [part.component, { level: part.risk?.level ?? 'quote', bar: part.bar }])),
      calls,
      answer,
      decisions: Object.fromEntries(
        planner.decisions.map((d) => [idOf(d.did), { accepted: d.accepted, reason: d.reason, ...(d.score !== undefined ? { score: d.score } : {}) }]),
      ),
      budgets: Object.fromEntries(planner.services.map((s) => [s, planner.budgetOf(s)])),
      offers: planner.offers.map((o) => ({
        service: o.service,
        agent: idOf(o.did),
        offerId: o.offer.offerId,
        price: o.offer.price,
        refundable: o.offer.refundable,
        bookable: o.unbookable === undefined,
      })),
      ...(planner.plan
        ? {
            plan: {
              status: planner.plan.status,
              ...(planner.plan.reason ? { reason: planner.plan.reason } : {}),
              bookings: planner.plan.bookings.map((c) => ({
                service: c.service,
                agent: idOf(c.did),
                offerId: c.offer.offerId,
                price: c.offer.price,
                ...(c.level ? { level: c.level } : {}),
              })),
              dropped: planner.plan.dropped,
              reasons: planner.plan.reasons,
            },
          }
        : {}),
      approvals: (planner.plan?.approvals ?? []).map((a) => ({ component: a.component, hash: a.delegation.hash, narrows: a.narrows })),
      delegations: planner.delegations.map((d) => ({ agent: idOf(d.target.did), action: d.target.action, budget: d.budget, hash: d.hash })),
      bookings: planner.booked.map((b) => ({
        service: b.service,
        agent: idOf(b.did),
        offerId: b.confirmation.offerId,
        bookingRef: b.confirmation.bookingRef,
        price: b.confirmation.price,
      })),
      cancellations: planner.bookings
        .filter((b) => b.cancellation)
        .map((b) => ({ service: b.service, agent: idOf(b.did), bookingRef: b.confirmation.bookingRef, refunded: b.cancellation!.refunded })),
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
    if (outcome.plan && outcome.plan.status !== 'booked') step(`The plan: ${outcome.plan.status}${outcome.plan.reason ? ` (${outcome.plan.reason})` : ''}`)
    for (const b of outcome.bookings) step(`${b.service.padEnd(7)} ${name(deployment.dids[b.agent]).padEnd(26)} ${b.offerId.padEnd(22)} ${formatMoney(b.price)}`)
    for (const c of outcome.cancellations) step(`${c.service.padEnd(7)} ${name(deployment.dids[c.agent]).padEnd(26)} ${c.bookingRef.padEnd(22)} cancelled, ${formatMoney(c.refunded)} refunded`)
    for (const d of outcome.plan?.dropped ?? []) step(`${d.service.padEnd(7)} left out: ${d.reason}`)
    step(`Total ${formatMoney(outcome.total)}, within the caps (${formatMoney(planner.limit)} in all)${outcome.conversion ? ` (${formatMoney(outcome.conversion.converted)})` : ''}`)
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
