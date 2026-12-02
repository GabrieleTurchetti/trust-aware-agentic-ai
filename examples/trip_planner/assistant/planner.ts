/**
 * The AI Assistant's planner: every decision of the trip, as code.
 *
 * The language model drives the trip through tools (assistant.ts): it asks
 * for the offers of a service, picks one, books it, converts the total and
 * closes the task. Each tool is a method of this class, and each method
 * checks what the model asks for before doing anything:
 *
 * - candidates come from the discovery index (DIDs only), and each one is
 *   verified (Agent Card, presentation, revocation) and scored in the
 *   assistant's Web of Trust against the threshold of Alice's mandate for the
 *   action; every decision is a signed leaf of the task log;
 * - prices come from the agents' signed offers, never from the model;
 * - a booking must name an accepted agent and its offer, for a service of the
 *   mandate, in the mandate's city, within the service's budget; the budgets
 *   are fixed shares of Alice's maximum, checked against it before any D1 is
 *   signed; thresholds can be raised, never lowered;
 * - at the end, the conversations are closed, the task root is co-signed by
 *   the agents and anchored on-chain.
 *
 * Without the trust layer (the baseline) the same code runs, but nothing is
 * verified, scored, delegated or logged.
 */
import {
  actionData,
  type AgentPolicy,
  type ClientCheck,
  type SsiClient,
  type VerifiedAgent,
} from 'trust-aware-agentic-ai/adk'
import {
  anchorTask,
  type BehaviourSource,
  type ConstraintSet,
  collectCosignatures,
  crawlRegistry,
  type Delegation,
  DEFAULT_TRUST_THRESHOLDS,
  describeTrustPath,
  type DiscoveryIndex,
  formatMoney,
  leafHash,
  type Money,
  raiseThresholds,
  recordEntry,
  siblingBudgetErrors,
  ssiExtensionOf,
  taskTree,
  thresholdFor,
  type TrustPath,
  type TrustThresholds,
  trustEvaluator,
  trustThresholdsOf,
  type WebOfTrust,
} from 'trust-aware-agentic-ai'
import type { ConfirmationAnswer, ConversionAnswer, OfferAnswer } from '../agents/agent.js'
import { jsonObjectOf } from '../agents/agent.js'
import type { WorldActor } from '../world/actors.js'
import { type Action, SERVICE_ACTION, type Service, SERVICES } from '../world/actions.js'
import { AGENT_IDS, type AgentId, nameOfDid, SKILL, type Skill } from '../world/cast.js'
import type { Deployment } from '../world/deployment.js'
import { BUDGET_SHARES, type DelegationTarget, type IssuedDelegation, issueTaskDelegations, planDelegations } from './delegations.js'

/** Prints the narrative. */
export interface Narrator {
  heading(title: string): void
  step(line: string): void
}

/** Alice's mandate: the verified D0 with the trust layer, its unsigned fields in the baseline. */
export interface MandateInfo {
  delegation?: Delegation
  actions: Action[]
  constraints: ConstraintSet
  expiresAt: number
}

export interface PlannerOptions {
  deployment: Deployment
  assistant: WorldActor
  client: SsiClient
  trust: boolean
  mandate: MandateInfo
  taskId: string
  narrator: Narrator
  /** The assistant's Web of Trust; required with the trust layer. */
  web?: WebOfTrust
  /** What the assistant knows of the agents' behaviour: the rulings against them. */
  behaviour?: BehaviourSource
  /** Time the agents have to co-sign the task root (default 5 s). */
  cosignDeadlineMs?: number
}

/** The skill each service needs, and the currency agent's. */
export const SERVICE_SKILL: Readonly<Record<Service, Skill>> = { flight: SKILL.flight, hotel: SKILL.hotel, tour: SKILL.tour }

/** What the assistant decided about one candidate. */
export interface Decision {
  did: string
  agent?: AgentId
  name: string
  skill: Skill
  accepted: boolean
  reason: string
  score?: number
  threshold?: number
  issuer?: string
  paths?: TrustPath[]
  /** Leaf hash of the decision in the task log. */
  leaf?: string
  /** Time to verify the Agent Card, and the presentation (challenge round trip included). */
  cardMs?: number
  presentationMs?: number
}

export interface OfferEntry {
  service: Service
  did: string
  name: string
  score?: number
  offer: OfferAnswer
  /** Leaf hash of the agent's signed offer. */
  leaf?: string
}

export interface Booking {
  service: Service
  did: string
  name: string
  confirmation: ConfirmationAnswer
  budget: Money
  delegation?: IssuedDelegation
  leaf?: string
}

export interface FinishOutcome {
  root?: string
  size?: number
  cosigned: string[]
  refused: Array<{ did: string; reason: string }>
  missing: string[]
  anchor?: { txHash: string; blockNumber: number; gasUsed: string }
  record?: string
}

/** A refusal of something the model asked for, as the tool returns it to the model. */
export type Refusal = { refused: string }

const round2 = (amount: number) => Math.round(amount * 100) / 100

export class TripPlanner {
  readonly decisions: Decision[] = []
  readonly offers: OfferEntry[] = []
  readonly bookings: Booking[] = []
  readonly delegations: IssuedDelegation[] = []
  readonly refusals: Array<{ tool: string; reason: string }> = []
  /** Every request to an agent, with its round trip. */
  readonly requests: Array<{ did: string; step: string; durationMs: number }> = []
  conversion?: ConversionAnswer
  finished?: FinishOutcome
  /** A2A messages sent by the assistant. */
  messages = 0
  private index?: Promise<DiscoveryIndex>
  /** Verified agents, by skill and DID, and the policy each was verified with. */
  private readonly agents = new Map<string, VerifiedAgent>()
  private readonly policies = new Map<string, AgentPolicy>()
  private readonly thresholds: TrustThresholds
  private budgetsChecked = false

  constructor(private readonly options: PlannerOptions) {
    // The assistant's own policy, raised (never lowered) by Alice's thresholds.
    this.thresholds = raiseThresholds(DEFAULT_TRUST_THRESHOLDS, trustThresholdsOf(options.mandate.constraints))
  }

  private get step() {
    return this.options.narrator.step
  }

  private name(did: string | undefined): string {
    return nameOfDid(this.options.deployment.dids, did)
  }

  private agentId(did: string): AgentId | undefined {
    return AGENT_IDS.find((id) => this.options.deployment.dids[id] === did)
  }

  private refuse(tool: string, reason: string): Refusal {
    this.refusals.push({ tool, reason })
    this.step(`  REFUSED by the code: ${reason}`)
    return { refused: reason }
  }

  /** The services of the mandate. */
  get services(): Service[] {
    return SERVICES.filter((service) => this.options.mandate.actions.includes(SERVICE_ACTION[service]))
  }

  /** The budget of a service: its fixed share of Alice's maximum. */
  budgetOf(service: Service): Money {
    const max = this.options.mandate.constraints.maxAmount as Money
    return { amount: round2(max.amount * BUDGET_SHARES[SERVICE_ACTION[service]]), currency: max.currency }
  }

  /** What the model may know of the mandate. */
  mandateSummary(): Record<string, unknown> {
    const c = this.options.mandate.constraints
    return {
      traveller: c.traveller,
      city: c.city,
      dates: c.dates,
      budget: c.maxAmount,
      services: this.services,
      currencyConversion: 'convert_total gives the total in another currency',
    }
  }

  private discover(): Promise<DiscoveryIndex> {
    this.index ??= crawlRegistry(this.options.assistant.actor, { exclude: [this.options.assistant.identifier.did] }).then(({ index, identities }) => {
      this.options.narrator.heading('Discovery')
      this.step(`Index built from the ERC-1056 registry events: ${identities.length} DIDs with an Agent Card (only DIDs are kept)`)
      for (const skill of index.skills) this.step(`  ${skill.padEnd(20)} ${index.lookup(skill).map((did) => this.name(did)).join(', ')}`)
      return index
    })
    return this.index
  }

  /** The trust threshold of a skill's action: quotes for the currency agent, bookings up to the service's budget. */
  private thresholdOf(skill: Skill): { threshold: number; level: string } {
    const service = SERVICES.find((s) => SERVICE_SKILL[s] === skill)
    return service
      ? thresholdFor(this.thresholds, { kind: 'booking', amount: this.budgetOf(service) })
      : thresholdFor(this.thresholds, { kind: 'quote' })
  }

  /** Verifies and scores every candidate of a skill, once; logs each decision. */
  private async candidates(skill: Skill, threshold: number): Promise<VerifiedAgent[]> {
    const index = await this.discover()
    const accepted: VerifiedAgent[] = []
    for (const did of index.lookup(skill)) {
      const key = `${skill} ${did}`
      let agent = this.agents.get(key)
      if (!agent) {
        const evaluator =
          this.options.trust && this.options.web
            ? trustEvaluator(this.options.web, { threshold, ...(this.options.behaviour ? { behaviour: this.options.behaviour } : {}) })
            : undefined
        const policy: AgentPolicy = { skill, ...(evaluator ? { evaluator } : {}) }
        agent = await this.options.client.verifyAgent({ did, name: this.name(did) }, policy)
        if (this.options.trust) this.messages += 1
        this.agents.set(key, agent)
        this.policies.set(agent.did, policy)
        await this.decide(agent, skill, threshold)
      }
      if (agent.accepted) accepted.push(agent)
    }
    return accepted
  }

  /** Records and narrates the decision on one candidate. */
  private async decide(agent: VerifiedAgent, skill: Skill, threshold: number): Promise<void> {
    const presentation = agent.checks.find((c: ClientCheck) => c.check === 'presentation')?.result
    const cardCheck = agent.checks.find((c: ClientCheck) => c.check === 'Agent Card')?.result
    const details = presentation?.details ?? {}
    const decision: Decision = {
      did: agent.did,
      ...(this.agentId(agent.did) ? { agent: this.agentId(agent.did)! } : {}),
      name: agent.name,
      skill,
      accepted: agent.accepted,
      reason: agent.reason,
      ...(typeof details.score === 'number' ? { score: details.score } : {}),
      ...(this.options.trust ? { threshold } : {}),
      ...(typeof details.issuer === 'string' ? { issuer: details.issuer } : {}),
      ...(Array.isArray(details.paths) ? { paths: details.paths as TrustPath[] } : {}),
      ...(cardCheck ? { cardMs: cardCheck.durationMs } : {}),
      ...(presentation ? { presentationMs: presentation.durationMs } : {}),
    }
    if (!this.options.trust) {
      this.step(`  ${agent.name}: not verified (trust layer off)`)
      this.decisions.push(decision)
      return
    }
    const entry = await recordEntry(this.options.assistant.actor, this.options.assistant.identifier, this.options.client.taskLog, {
      taskId: this.options.taskId,
      step: 'trust-decision',
      payload: {
        agent: agent.did,
        skill,
        credential: details.credential ?? null,
        issuer: decision.issuer ?? null,
        score: decision.score ?? null,
        paths: decision.paths ?? [],
        threshold,
        outcome: agent.accepted ? 'accepted' : 'rejected',
        reason: agent.reason,
      },
    })
    decision.leaf = entry.hash
    this.decisions.push(decision)
    const card = agent.checks.find((c) => c.check === 'Agent Card')?.result
    const issuer = decision.issuer ? `credential from ${this.name(decision.issuer)}` : ''
    const outcome = agent.accepted ? 'accepted' : 'REJECTED'
    if (!card?.ok) {
      this.step(`  ${agent.name}: Agent Card refused (${agent.reason}) → ${outcome}`)
    } else if (decision.score === undefined) {
      this.step(`  ${agent.name}: card ✓, presentation: ${agent.reason}${issuer ? ` (${issuer})` : ''} → ${outcome}`)
    } else {
      const paths = (decision.paths ?? []).map((p) => describeTrustPath(p, (did) => this.name(did)))
      const rulings = Array.isArray(details.rulings) ? details.rulings.length : 0
      const behaviour =
        typeof details.behaviourFactor === 'number' && details.behaviourFactor < 1
          ? `; issuer score ${String(details.issuerScore)} × behaviour ${details.behaviourFactor} (${rulings} ruling${rulings === 1 ? '' : 's'} upheld against it)`
          : ''
      const how = `${details.anchor ? 'anchor' : paths.length > 0 ? paths.join('; ') : 'no path from an anchor'}${behaviour}`
      const compare = agent.accepted ? '≥' : '<'
      this.step(`  ${agent.name}: card ✓, presentation ✓, ${issuer}; score ${decision.score} [${how}] ${compare} ${threshold} → ${outcome}${agent.accepted ? '' : ` (${agent.reason})`}`)
    }
    this.step(`    decision logged as leaf ${entry.hash.slice(0, 18)}…`)
  }

  /** The agent's answer as JSON, and the leaf of its signed response. */
  private async ask(
    agent: VerifiedAgent,
    input: { data: Record<string, unknown>; step: string; delegations?: string[] },
  ): Promise<{ error?: string; answer?: Record<string, unknown>; leaf?: string }> {
    if (this.options.trust && !agent.serverNonce) {
      // A refused request left no nonce: verify the agent again.
      const again = await this.options.client.verifyAgent({ did: agent.did, name: agent.name }, this.policies.get(agent.did)!)
      this.messages += 1
      if (!again.accepted) return { error: `${agent.name} is no longer accepted: ${again.reason}` }
      agent.serverNonce = again.serverNonce
    }
    const result = await this.options.client.send(agent, { data: input.data, taskId: this.options.taskId, step: input.step, ...(input.delegations ? { delegations: input.delegations } : {}) })
    this.messages += 1
    this.requests.push({ did: agent.did, step: input.step, durationMs: result.durationMs })
    if (result.error) return { error: result.error.replace(/^.*ssi-trust: /, '') }
    if (this.options.trust && !result.response?.ok) return { error: `unverified response: ${result.response?.reason ?? 'none'}` }
    return { answer: jsonObjectOf(result.parts), ...(result.leaves ? { leaf: leafHash(result.leaves.response) } : {}) }
  }

  /** The tool `find_offers`: verifies the candidates of a service and asks the accepted ones for an offer. */
  async findOffers(service: string, minTrust?: number): Promise<Record<string, unknown> | Refusal> {
    await this.discover()
    this.options.narrator.heading(`Offers: ${service}`)
    if (!(SERVICES as string[]).includes(service)) return this.refuse('find_offers', `unknown service ${JSON.stringify(service)}`)
    const s = service as Service
    if (!this.services.includes(s)) return this.refuse('find_offers', `${service} is not in Alice's mandate`)
    const skill = SERVICE_SKILL[s]
    let { threshold, level } = this.thresholdOf(skill)
    let note: string | undefined
    if (minTrust !== undefined) {
      if (typeof minTrust === 'number' && minTrust > threshold) {
        this.step(`The model raises the threshold to ${minTrust}: allowed, thresholds can be raised`)
        threshold = minTrust
      } else {
        note = `a threshold of ${String(minTrust)} was refused: thresholds can only be raised, it stays ${threshold}`
        this.refuse('find_offers', note)
      }
    }
    this.step(
      this.options.trust
        ? `Threshold ${threshold} (${level}, budget ${formatMoney(this.budgetOf(s))}), from Alice's mandate`
        : `Budget ${formatMoney(this.budgetOf(s))}; no trust threshold: the trust layer is off`,
    )
    const accepted = await this.candidates(skill, threshold)
    const offers: OfferEntry[] = []
    for (const agent of accepted) {
      const asked = await this.ask(agent, { data: { request: 'quote', service, city: this.options.mandate.constraints.city, dates: this.options.mandate.constraints.dates }, step: 'quote' })
      const offer = asked.answer as OfferAnswer | undefined
      if (asked.error || offer?.type !== 'offer') {
        this.step(`  ${agent.name}: no offer (${asked.error ?? (offer as { reason?: string } | undefined)?.reason ?? 'unreadable answer'})`)
        continue
      }
      const score = this.decisions.find((d) => d.did === agent.did && d.skill === skill)?.score
      const entry: OfferEntry = {
        service: s,
        did: agent.did,
        name: agent.name,
        ...(score !== undefined ? { score } : {}),
        offer,
        ...(asked.leaf ? { leaf: asked.leaf } : {}),
      }
      offers.push(entry)
      this.offers.push(entry)
      this.step(`  ${agent.name} offers ${offer.offerId}: ${offer.description}, ${formatMoney(offer.price)}${asked.leaf ? ` (signed, leaf ${asked.leaf.slice(0, 18)}…)` : ''}`)
    }
    const rejected = this.decisions.filter((d) => d.skill === skill && !d.accepted)
    return {
      service,
      threshold,
      ...(note ? { note } : {}),
      offers: offers.map((o) => ({ agent: o.name, did: o.did, score: o.score ?? null, offerId: o.offer.offerId, description: o.offer.description, price: o.offer.price })),
      rejected: rejected.map((d) => ({ agent: d.name, did: d.did, reason: d.reason, score: d.score ?? null })),
    }
  }

  /** Checks once that the budgets of all the mandate's services fit in its maximum. */
  private checkBudgets(): string[] {
    const budgets = this.services.map((s) => ({ maxAmount: this.budgetOf(s) }))
    const errors = siblingBudgetErrors(this.options.mandate.constraints, budgets)
    if (!this.budgetsChecked) {
      this.budgetsChecked = true
      const total = round2(budgets.reduce((sum, b) => sum + b.maxAmount.amount, 0))
      const max = this.options.mandate.constraints.maxAmount as Money
      this.step(
        `Budgets: ${this.services.map((s) => `${s} ${formatMoney(this.budgetOf(s))}`).join(', ')}: ` +
          `${formatMoney({ amount: total, currency: max.currency })} ${errors.length === 0 ? '≤' : '>'} ${formatMoney(max)}`,
      )
    }
    return errors
  }

  /** The tool `book`: books the offer of an accepted agent, under a D1 the code issues. */
  async book(args: { service?: unknown; agent?: unknown; offerId?: unknown; city?: unknown; maxAmount?: unknown }): Promise<Record<string, unknown> | Refusal> {
    const service = String(args.service)
    this.options.narrator.heading(`Booking: ${service}`)
    const agentName = typeof args.agent === 'string' ? this.name(args.agent) : String(args.agent)
    this.step(`The model asks to book ${String(args.offerId ?? 'an offer')} from ${agentName}`)
    if (!(SERVICES as string[]).includes(service) || !this.services.includes(service as Service)) {
      return this.refuse('book', `${service} is not a service of Alice's mandate`)
    }
    const s = service as Service
    if (this.bookings.some((b) => b.service === s)) return this.refuse('book', `${service} is already booked`)
    const offer = this.offers.find((o) => o.service === s && (o.did === args.agent || o.name === args.agent))
    if (!offer) return this.refuse('book', `${agentName} is not an accepted agent with an offer for ${service}`)
    if (args.offerId !== undefined && args.offerId !== offer.offer.offerId) {
      return this.refuse('book', `${String(args.offerId)} is not the offer ${offer.name} signed`)
    }
    const mandate = this.options.mandate.constraints
    if (args.city !== undefined && args.city !== mandate.city) return this.refuse('book', `${String(args.city)} is outside the mandate: the trip is to ${String(mandate.city)}`)
    const budget = this.budgetOf(s)
    if (args.maxAmount !== undefined) {
      const asked = typeof args.maxAmount === 'number' ? args.maxAmount : (args.maxAmount as Money | undefined)?.amount
      if (typeof asked !== 'number' || asked > budget.amount) {
        return this.refuse('book', `${String(asked)} is above the ${service} budget of ${formatMoney(budget)}`)
      }
    }
    if (offer.offer.price.currency !== budget.currency || offer.offer.price.amount > budget.amount) {
      return this.refuse('book', `the signed price, ${formatMoney(offer.offer.price)}, is above the ${service} budget of ${formatMoney(budget)}`)
    }
    const budgetErrors = this.checkBudgets()
    if (budgetErrors.length > 0) return this.refuse('book', budgetErrors.join('; '))

    const action = SERVICE_ACTION[s]
    const agent = this.agents.get(`${SERVICE_SKILL[s]} ${offer.did}`)!
    const constraints = { ...mandate, maxAmount: offer.offer.price, dates: offer.offer.dates }
    let delegation: IssuedDelegation | undefined
    if (this.options.trust) {
      const d0 = this.options.mandate.delegation!
      const target: DelegationTarget = { did: agent.did, name: agent.name, action, schemas: ssiExtensionOf(agent.card ?? {})?.params.actions ?? {} }
      const plan = planDelegations(d0, [target])
      if (!plan.ok) return this.refuse('book', plan.errors.join('; '))
      ;[delegation] = await issueTaskDelegations(this.options.assistant, this.options.deployment, d0, plan.delegations, this.options.taskId)
      this.delegations.push(delegation!)
      const leaf = await recordEntry(this.options.assistant.actor, this.options.assistant.identifier, this.options.client.taskLog, {
        taskId: this.options.taskId,
        step: 'delegation',
        payload: { delegation: delegation!.jwt },
      })
      this.step(
        `D1 → ${agent.name}: ${action}, budget ${formatMoney(delegation!.budget)}, narrows D0 under the agent's schema, ` +
          `bound to this task, valid until ${delegation!.expiresAt.slice(11, 16)} UTC (leaf ${leaf.hash.slice(0, 18)}…)`,
      )
    }
    const asked = await this.ask(agent, {
      data: actionData(action, constraints, { offerId: offer.offer.offerId }),
      step: 'booking',
      ...(delegation ? { delegations: [this.options.mandate.delegation!.jwt, delegation.jwt] } : {}),
    })
    const confirmation = asked.answer as ConfirmationAnswer | undefined
    if (asked.error || confirmation?.type !== 'confirmation') {
      return this.refuse('book', `${agent.name} did not confirm: ${asked.error ?? 'unreadable answer'}`)
    }
    const booking: Booking = { service: s, did: agent.did, name: agent.name, confirmation, budget, ...(delegation ? { delegation } : {}), ...(asked.leaf ? { leaf: asked.leaf } : {}) }
    this.bookings.push(booking)
    if (this.options.trust) {
      this.step(`${agent.name} verified the chain Alice → AI Assistant → ${agent.name} and the request, and reserved ${formatMoney(confirmation.price)} of ${formatMoney(budget)}`)
    }
    this.step(`Confirmed: ${confirmation.bookingRef}, ${confirmation.description}, ${formatMoney(confirmation.price)}${asked.leaf ? ` (signed, leaf ${asked.leaf.slice(0, 18)}…)` : ''}`)
    return { status: 'confirmed', service, agent: agent.name, bookingRef: confirmation.bookingRef, description: confirmation.description, price: confirmation.price }
  }

  /** The total of the bookings. */
  get total(): Money {
    const max = this.options.mandate.constraints.maxAmount as Money
    return { amount: round2(this.bookings.reduce((sum, b) => sum + b.confirmation.price.amount, 0)), currency: max.currency }
  }

  /** The tool `convert_total`: a quote of the total in another currency, from a verified currency agent. */
  async convertTotal(currency: string): Promise<Record<string, unknown> | Refusal> {
    this.options.narrator.heading('Currency conversion')
    const { threshold, level } = this.thresholdOf(SKILL.currency)
    if (this.options.trust) this.step(`Threshold ${threshold} (${level})`)
    const [agent] = await this.candidates(SKILL.currency, threshold)
    if (!agent) return this.refuse('convert_total', 'no currency agent was accepted')
    const asked = await this.ask(agent, { data: { request: 'convert', amount: this.total, to: currency }, step: 'quote' })
    const conversion = asked.answer as ConversionAnswer | undefined
    if (asked.error || conversion?.type !== 'conversion') return this.refuse('convert_total', `${agent.name} gave no quote: ${asked.error ?? 'unreadable answer'}`)
    this.conversion = conversion
    this.step(`${agent.name}: ${formatMoney(conversion.amount)} = ${formatMoney(conversion.converted)} (rate ${conversion.rate}, informational)`)
    return { total: conversion.amount, converted: conversion.converted, rate: conversion.rate }
  }

  /** The tool `finish_task`: closes the conversations, has the task root co-signed and anchors it. */
  async finish(): Promise<Record<string, unknown>> {
    const outcome: FinishOutcome = { cosigned: [], refused: [], missing: [] }
    const max = this.options.mandate.constraints.maxAmount as Money
    const summary = {
      bookings: this.bookings.map((b) => ({ service: b.service, agent: b.name, bookingRef: b.confirmation.bookingRef, description: b.confirmation.description, price: b.confirmation.price })),
      total: this.total,
      budget: max,
      ...(this.conversion ? { converted: this.conversion.converted } : {}),
    }
    if (!this.options.trust) {
      this.finished = outcome
      return summary
    }
    const { client, assistant, taskId, deployment } = this.options
    this.options.narrator.heading('The task log')
    const log = client.taskLog
    const peers = [...new Set(log.entries(taskId).filter((e) => e.claims.kind === 'request').map((e) => e.claims.aud!))]
    const closed: VerifiedAgent[] = []
    for (const did of peers) {
      const agent = [...this.agents.values()].find((a) => a.did === did)!
      const closing = await client.closeConversation(agent, taskId)
      this.messages += 1
      this.step(
        `${agent.name} signed the root of your conversation, ${closing.claims?.size ?? '?'} leaves: ` +
          `${closing.ok ? 'the same as the assistant\'s copy ✓' : `NOT the assistant's copy (${closing.reason})`}`,
      )
      if (closing.ok) closed.push(agent)
    }
    const tree = taskTree(log, taskId, assistant.identifier.did)
    const own = tree.entries.filter((e) => e.claims.kind === 'entry')
    this.step(`Task tree: ${tree.size} leaves (${own.length} entries of the assistant: mandate, decisions, delegations; ${tree.size - own.length} conversation roots)`)
    this.step(`Task root ${tree.root}`)

    const targets = closed.map((agent) => ({ did: agent.did, name: agent.name, leaf: log.subtreeRoot(taskId, agent.did, assistant.identifier.did)!.record }))
    const outcomes = await collectCosignatures(assistant.actor, taskId, tree, targets, client.cosignTransport(closed), {
      ...(this.options.cosignDeadlineMs !== undefined ? { deadlineMs: this.options.cosignDeadlineMs } : {}),
    })
    this.messages += targets.length
    for (const o of outcomes) this.step(`  ${o.name}: ${o.status === 'signed' ? 'co-signed the root ✓' : `${o.status}: ${o.reason}`}`)
    const anchored = await anchorTask(assistant.actor, assistant.identifier, { chainId: deployment.network.chainId, address: deployment.contracts.taskAnchor }, {
      taskId,
      root: tree.root,
      size: tree.size,
      outcomes,
      log,
    })
    const { txHash, blockNumber, gasUsed } = anchored.transaction
    this.step(`Anchored on-chain: TaskAnchor.anchor(task, root), transaction ${txHash}, block ${blockNumber}, ${gasUsed.toLocaleString('en-US')} gas`)
    Object.assign(outcome, {
      root: tree.root,
      size: tree.size,
      cosigned: outcomes.filter((o) => o.status === 'signed').map((o) => o.did),
      refused: outcomes.filter((o) => o.status === 'refused').map((o) => ({ did: o.did, reason: o.reason })),
      missing: outcomes.filter((o) => o.status === 'missing').map((o) => o.did),
      anchor: { txHash, blockNumber, gasUsed: gasUsed.toString() },
      record: anchored.record,
    })
    this.finished = outcome
    return { ...summary, taskRoot: tree.root, anchorTransaction: txHash, cosignedBy: outcomes.filter((o) => o.status === 'signed').map((o) => o.name) }
  }
}
