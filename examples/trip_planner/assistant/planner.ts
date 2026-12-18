/**
 * The AI Assistant's planner: every decision of the trip, as code.
 *
 * The model reads the context, the rule decides. The language model drives
 * the trip through tools (assistant.ts): it asks for the offers of each
 * service, proposes a plan, has it carried out, converts the total if Alice
 * asked for it and closes the task. Each tool is a method of this class, and
 * each method checks what the model asks for before doing anything:
 *
 * - candidates come from the discovery index (DIDs only), and each one is
 *   verified (Agent Card, presentation, revocation) and scored in the
 *   assistant's Web of Trust: an agent that scores at least the quote bar
 *   (0.5) is asked for an offer, and it may be booked only if it scores at
 *   least the bar of the level of risk of its part of Alice's mandate (0.6,
 *   0.7, 0.8 for a low, medium, high booking): the levels come from the
 *   facts Alice confirmed, computed by the rule, never by the model; the
 *   arbiter of disputes with each agent is the first arbiter of Alice's
 *   mandate that its card accepts, and an agent with none in common may
 *   quote but not be booked; every decision is a signed leaf of the task
 *   log, and the first request to an agent names its arbiter;
 * - prices come from the agents' signed offers, never from the model;
 * - a plan names one bookable offer for each part that has one: an agent
 *   that may be booked, and its offer, in the city, within the cap,
 *   refundable where Alice wants it so; the amount counts per agent, so an
 *   agent that takes several bookings is held to the bar of their sum; a
 *   part the trip needs with no bookable offer stops the trip before
 *   anything is booked, an optional one is left out;
 * - a plan with a high-risk booking, or with an agent that qualifies only
 *   because Alice lowered a level, needs her approval: her wallet shows her
 *   the plan and signs one approval (D0′) per booking, which pins the offer,
 *   the agent and the price; the assistant verifies each one against the
 *   plan, checks that it narrows the root of its part, and logs it;
 * - the bookings go ahead refundable first, each under a D1 that narrows
 *   Alice's approval of it, or the root of its part when the plan needed no
 *   approval; if a booking the trip needs fails, the refundable bookings
 *   already made are cancelled (the compensation), and an optional booking
 *   that fails is left out;
 * - at the end, the conversations are closed, the task root is co-signed by
 *   the agents and anchored on-chain.
 *
 * Without the trust layer (the baseline) the same code runs, but nothing is
 * verified, scored, delegated, approved or logged.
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
  BARS,
  chooseArbiter,
  collectCosignatures,
  type ConstraintSet,
  constraintValueError,
  crawlRegistry,
  createStatusChecker,
  type DateRange,
  describeTrustPath,
  type DiscoveryIndex,
  formatMoney,
  leafHash,
  type MandateArbiter,
  type Money,
  REASON,
  recordEntry,
  type RiskLevel,
  type RulingSource,
  ssiExtensionOf,
  taskTree,
  type TrustPath,
  trustEvaluator,
  W_AGENT,
  type WebOfTrust,
} from 'trust-aware-agentic-ai'
import type { CancellationAnswer, ConfirmationAnswer, ConversionAnswer, OfferAnswer } from '../agents/agent.js'
import { jsonObjectOf } from '../agents/agent.js'
import { type ApprovalOutcome, assessPlan, type PlanRequest, SCORE_TOLERANCE } from '../wallet/approval.js'
import type { WorldActor } from '../world/actors.js'
import { type Component, isService, SERVICE_ACTION, type Service, SERVICES } from '../world/actions.js'
import { AGENT_IDS, type AgentId, nameOfDid, SKILL, type Skill } from '../world/cast.js'
import type { Deployment } from '../world/deployment.js'
import { type VerifiedApproval, verifyApprovals } from './approval.js'
import { type DelegationTarget, type IssuedDelegation, issueTaskDelegations, planDelegation } from './delegations.js'
import type { MandateInfo, MandatePart } from './mandate.js'

/** Prints the narrative. */
export interface Narrator {
  heading(title: string): void
  step(line: string): void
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
  /** The rulings against the agents, read from the RulingRegistry at every decision. */
  rulings?: RulingSource
  /** Asks Alice, through her wallet, to approve a plan; without it, a plan that needs her approval is not carried out. */
  approve?: (request: PlanRequest) => Promise<ApprovalOutcome>
  /** Time the agents have to co-sign the task root (default 5 s). */
  cosignDeadlineMs?: number
}

/** The skill each service needs. */
export const SERVICE_SKILL: Readonly<Record<Service, Skill>> = { flight: SKILL.flight, hotel: SKILL.hotel, tour: SKILL.tour }

/** The part of the mandate an agent of `skill` works for: its booking, or the quote of the currency agent. */
export function componentOf(skill: Skill): Component {
  return SERVICES.find((s) => SERVICE_SKILL[s] === skill) ?? 'currency'
}

/** What the assistant decided about one candidate. */
export interface Decision {
  did: string
  agent?: AgentId
  name: string
  skill: Skill
  /** It may be booked for its part (the currency agent: asked for its quote): its score clears the bar of the part. */
  accepted: boolean
  /** It may quote: verified, and its score clears the quote bar. */
  quotes: boolean
  reason: string
  score?: number
  /** The bar of its part. */
  threshold?: number
  issuer?: string
  paths?: TrustPath[]
  /** The arbiter of disputes with an agent that may quote; or why it has none, and may not be booked. */
  arbiter?: MandateArbiter
  arbiterReason?: string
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
  /** Why it cannot be booked, in plain words; absent when it can. */
  unbookable?: string
}

/** One booking of the plan. */
export interface PlannedBooking {
  service: Service
  did: string
  name: string
  offer: OfferAnswer
  score?: number
  /** The trip needs it. */
  required: boolean
  /** With the trust layer: its level within the plan (on the sum per agent, after Alice's override) and its bar. */
  level?: RiskLevel
  bar?: number
  /** Why Alice must approve it, if she must. */
  approval?: string
}

/**
 * Where the plan stands: `impossible` (a part the trip needs has no bookable
 * offer), `ready` (no approval needed), `approved` or `declined` by Alice,
 * then `booked` or `failed` (a booking the trip needs was not confirmed).
 */
export type PlanStatus = 'impossible' | 'ready' | 'approved' | 'declined' | 'booked' | 'failed'

/** The plan of the trip, as the code accepted it. */
export interface TripPlan {
  status: PlanStatus
  bookings: PlannedBooking[]
  /** Optional parts left out, and why. */
  dropped: Array<{ service: Service; reason: string }>
  /** Why Alice was asked to approve it. */
  reasons: string[]
  /** Why it is impossible, declined or failed. */
  reason?: string
  /** Alice's approvals (D0′), verified. */
  approvals: VerifiedApproval[]
}

export interface Booking {
  service: Service
  did: string
  name: string
  confirmation: ConfirmationAnswer
  /** The cap of its part. */
  budget: Money
  delegation?: IssuedDelegation
  /** Alice's approval it was made under. */
  approval?: VerifiedApproval
  leaf?: string
  /** Its cancellation, when the plan could not be completed. */
  cancellation?: CancellationAnswer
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

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const within = (inner: DateRange, outer: DateRange) => outer.from <= inner.from && inner.to <= outer.to

/** An offer the code can read: an agent's answer is checked like any other input. */
function isOffer(answer: unknown): answer is OfferAnswer {
  return (
    isObject(answer) &&
    answer.type === 'offer' &&
    typeof answer.offerId === 'string' &&
    typeof answer.description === 'string' &&
    typeof answer.city === 'string' &&
    typeof answer.refundable === 'boolean' &&
    constraintValueError('money', answer.price) === undefined &&
    constraintValueError('dateRange', answer.dates) === undefined
  )
}

export class TripPlanner {
  readonly decisions: Decision[] = []
  readonly offers: OfferEntry[] = []
  /** Every booking made, cancelled ones included. */
  readonly bookings: Booking[] = []
  readonly delegations: IssuedDelegation[] = []
  readonly refusals: Array<{ tool: string; reason: string }> = []
  /** Every request to an agent, with its round trip. */
  readonly requests: Array<{ did: string; step: string; durationMs: number }> = []
  /** The plan, once the code accepted one. */
  plan?: TripPlan
  conversion?: ConversionAnswer
  finished?: FinishOutcome
  /** A2A messages sent by the assistant. */
  messages = 0
  private index?: Promise<DiscoveryIndex>
  /** Verified agents, by skill and DID, and the policy each was verified with. */
  private readonly agents = new Map<string, VerifiedAgent>()
  private readonly policies = new Map<string, AgentPolicy>()
  /** What find_offers returned for each service. */
  private readonly found = new Map<Service, Record<string, unknown>>()

  constructor(private readonly options: PlannerOptions) {}

  /** The decision on an agent for a skill. */
  private decisionOf(did: string, skill: Skill): Decision | undefined {
    return this.decisions.find((d) => d.did === did && d.skill === skill)
  }

  /** The arbiter of disputes with an agent whose card delegates actions to it, or why there is none. */
  private arbiterFor(agent: VerifiedAgent, skill: Skill): Pick<Decision, 'arbiter' | 'arbiterReason'> {
    const params = ssiExtensionOf(agent.card ?? {})?.params
    if ((params?.callerRequirements?.delegatedActions ?? []).length === 0) return {}
    const accepted = params?.acceptedArbiters ?? []
    // The arbiters of the root of the agent's part, in Alice's order.
    const arbiter = chooseArbiter(this.partOf(componentOf(skill))?.arbiters ?? [], accepted)
    if (arbiter) return { arbiter }
    const theirs = accepted.length === 0 ? 'no arbiter' : `only ${accepted.map((did) => this.name(did)).join(', ')}`
    return { arbiterReason: `it accepts ${theirs}, none of the arbiters of Alice's mandate: it may quote, not be booked` }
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

  /** The part of the mandate for a component, if Alice asked for it. */
  partOf(component: Component): MandatePart | undefined {
    return this.options.mandate.parts.find((part) => part.component === component)
  }

  /** The bookings of the mandate, in its order. */
  get services(): Service[] {
    return this.options.mandate.parts.map((part) => part.component).filter(isService)
  }

  /** The budget of a booking: its cap in Alice's mandate. */
  budgetOf(service: Service): Money {
    return { ...(this.partOf(service)!.constraints.maxAmount as Money) }
  }

  /** The sum of the caps of the bookings. */
  get limit(): Money {
    const caps = this.services.map((s) => this.budgetOf(s))
    return { amount: round2(caps.reduce((sum, cap) => sum + cap.amount, 0)), currency: caps[0]?.currency ?? 'EUR' }
  }

  /** What the model may know of the mandate. */
  mandateSummary(): Record<string, unknown> {
    const { traveller, city, dates } = this.options.mandate
    const optional = this.services.filter((s) => !this.partOf(s)!.required)
    return {
      traveller,
      city,
      dates,
      services: this.services,
      caps: Object.fromEntries(this.services.map((s) => [s, this.budgetOf(s)])),
      ...(optional.length > 0 ? { optional } : {}),
      ...(this.partOf('currency') ? { currencyConversion: 'Alice asked for the total in another currency: convert_total gives it' } : {}),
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

  /** The bar of a skill's part: its level's, from the facts Alice confirmed; the quote bar for the currency agent. */
  private thresholdOf(skill: Skill): { threshold: number; level: string } {
    const part = this.partOf(componentOf(skill))
    return part?.risk ? { threshold: part.bar, level: `${part.risk.level} risk` } : { threshold: BARS.quote, level: 'a quote' }
  }

  /** Verifies and scores every candidate of a skill, once, at the quote bar; logs each decision. Returns those that may quote. */
  private async candidates(skill: Skill): Promise<VerifiedAgent[]> {
    const index = await this.discover()
    const quoting: VerifiedAgent[] = []
    for (const did of index.lookup(skill)) {
      const key = `${skill} ${did}`
      let agent = this.agents.get(key)
      if (!agent) {
        const evaluator =
          this.options.trust && this.options.web
            ? trustEvaluator(this.options.web, { threshold: BARS.quote, ...(this.options.rulings ? { rulings: this.options.rulings } : {}) })
            : undefined
        const policy: AgentPolicy = { skill, ...(evaluator ? { evaluator } : {}) }
        agent = await this.options.client.verifyAgent({ did, name: this.name(did) }, policy)
        if (this.options.trust) this.messages += 1
        this.agents.set(key, agent)
        this.policies.set(agent.did, policy)
        await this.decide(agent, skill)
      }
      if (agent.accepted) quoting.push(agent)
    }
    return quoting
  }

  /** Records and narrates the decision on one candidate: it may be booked, it may only quote, or it is rejected. */
  private async decide(agent: VerifiedAgent, skill: Skill): Promise<void> {
    const { threshold: bar } = this.thresholdOf(skill)
    const presentation = agent.checks.find((c: ClientCheck) => c.check === 'presentation')?.result
    const cardCheck = agent.checks.find((c: ClientCheck) => c.check === 'Agent Card')?.result
    const details = presentation?.details ?? {}
    const score = typeof details.score === 'number' ? details.score : undefined
    // Verified at the quote bar, it may quote; it may be booked if its score clears the bar of its part too.
    const accepted = agent.accepted && (!this.options.trust || (score ?? 0) + SCORE_TOLERANCE >= bar)
    const decision: Decision = {
      did: agent.did,
      ...(this.agentId(agent.did) ? { agent: this.agentId(agent.did)! } : {}),
      name: agent.name,
      skill,
      accepted,
      quotes: agent.accepted,
      reason: agent.accepted && !accepted ? REASON.belowThreshold : agent.reason,
      ...(score !== undefined ? { score } : {}),
      ...(this.options.trust ? { threshold: bar } : {}),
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
    if (agent.accepted) Object.assign(decision, this.arbiterFor(agent, skill))
    const entry = await recordEntry(this.options.assistant.actor, this.options.assistant.identifier, this.options.client.taskLog, {
      taskId: this.options.taskId,
      step: 'trust-decision',
      payload: {
        agent: agent.did,
        skill,
        credential: details.credential ?? null,
        issuer: decision.issuer ?? null,
        issuerScore: typeof details.issuerScore === 'number' ? details.issuerScore : null,
        rulings: Array.isArray(details.rulings) ? details.rulings : [],
        score: decision.score ?? null,
        paths: decision.paths ?? [],
        threshold: bar,
        quoteBar: BARS.quote,
        outcome: accepted ? 'accepted' : agent.accepted ? 'quote only' : 'rejected',
        reason: decision.reason,
        arbiter: decision.arbiter?.did ?? null,
        ...(decision.arbiterReason ? { arbiterReason: decision.arbiterReason } : {}),
      },
    })
    decision.leaf = entry.hash
    this.decisions.push(decision)
    const issuer = decision.issuer ? `credential from ${this.name(decision.issuer)}` : ''
    if (!cardCheck?.ok) {
      this.step(`  ${agent.name}: Agent Card refused (${agent.reason}) → REJECTED`)
    } else if (score === undefined) {
      this.step(`  ${agent.name}: card ✓, presentation: ${agent.reason}${issuer ? ` (${issuer})` : ''} → ${accepted ? 'accepted' : 'REJECTED'}`)
    } else {
      const paths = (decision.paths ?? []).map((p) => describeTrustPath(p, (did) => this.name(did)))
      const counted = (Array.isArray(details.rulings) ? details.rulings : []) as Array<{ t: number; factor: number }>
      const rulings = counted.some((r) => r.factor < 1)
        ? `; issuer score ${String(details.issuerScore)} × ${counted.map((r) => `(1 − ${W_AGENT} × ${r.t})`).join(' × ')}, ` +
          `${counted.length} ruling${counted.length === 1 ? '' : 's'} at fault`
        : ''
      const how = `${details.anchor ? 'anchor' : paths.length > 0 ? paths.join('; ') : 'no path from an anchor'}${rulings}`
      const verdict = accepted
        ? `≥ ${bar} → accepted`
        : agent.accepted
          ? `≥ ${BARS.quote} → may quote; < ${bar} → may not be booked (${decision.reason})`
          : `< ${BARS.quote} → REJECTED (${agent.reason})`
      this.step(`  ${agent.name}: card ✓, presentation ✓, ${issuer}; score ${score} [${how}] ${verdict}`)
    }
    if (decision.arbiter) this.step(`    disputes: ${decision.arbiter.name}, the first arbiter of Alice's mandate that its card accepts`)
    if (decision.arbiterReason) this.step(`    no arbiter in common: ${decision.arbiterReason}`)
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
    // A task the agent refused: the reason is the text of its status, signed like any answer.
    const state = result.reply?.kind === 'task' ? result.reply.status?.state : undefined
    if (state === 'failed' || state === 'rejected') return { error: result.text || `the task ${state}` }
    return { answer: jsonObjectOf(result.parts), ...(result.leaves ? { leaf: leafHash(result.leaves.response) } : {}) }
  }

  /** The tool `find_offers`: verifies the candidates of a service and asks those that may quote for an offer. */
  async findOffers(service: string): Promise<Record<string, unknown> | Refusal> {
    await this.discover()
    this.options.narrator.heading(`Offers: ${service}`)
    if (!(SERVICES as string[]).includes(service)) return this.refuse('find_offers', `unknown service ${JSON.stringify(service)}`)
    const s = service as Service
    if (!this.services.includes(s)) return this.refuse('find_offers', `${service} is not in Alice's mandate`)
    const known = this.found.get(s)
    if (known) {
      this.step('Asked already: the same offers')
      return known
    }
    const skill = SERVICE_SKILL[s]
    const part = this.partOf(s)!
    const { threshold: bar, level } = this.thresholdOf(skill)
    const refundable = part.constraints.refundable === true
    this.step(
      this.options.trust
        ? `Quotes from the agents that score at least ${BARS.quote}; booking at ${bar} (${level}: ` +
            `${refundable ? 'refundable' : 'non-refundable allowed'}, cap ${formatMoney(this.budgetOf(s))}), from the facts Alice confirmed`
        : `Cap ${formatMoney(this.budgetOf(s))}; no bar: the trust layer is off`,
    )
    const offers: OfferEntry[] = []
    for (const agent of await this.candidates(skill)) {
      const decision = this.decisionOf(agent.did, skill)
      // The first request to the agent names the arbiter of the engagement, if they have one.
      const arbiter = decision?.arbiter
      const { city, dates } = part.constraints
      const asked = await this.ask(agent, { data: { request: 'quote', service, city, dates, ...(arbiter ? { arbiter: arbiter.did } : {}) }, step: 'quote' })
      const offer = asked.answer
      if (asked.error || !isOffer(offer)) {
        this.step(`  ${agent.name}: no offer (${asked.error ?? (typeof offer?.reason === 'string' ? offer.reason : 'unreadable answer')})`)
        continue
      }
      const entry: OfferEntry = {
        service: s,
        did: agent.did,
        name: agent.name,
        ...(decision?.score !== undefined ? { score: decision.score } : {}),
        offer,
        ...(asked.leaf ? { leaf: asked.leaf } : {}),
      }
      const why = this.unbookable(entry)
      if (why) entry.unbookable = why
      offers.push(entry)
      this.offers.push(entry)
      this.step(
        `  ${agent.name} offers ${offer.offerId}: ${offer.description}, ${formatMoney(offer.price)}, ${offer.refundable ? 'refundable' : 'non-refundable'}` +
          `${asked.leaf ? ` (signed, leaf ${asked.leaf.slice(0, 18)}…)` : ''}`,
      )
      if (why) this.step(`    not bookable: ${why}`)
    }
    const rejected = this.decisions.filter((d) => d.skill === skill && !d.quotes)
    const result = {
      service,
      ...(this.options.trust ? { bar, quoteBar: BARS.quote } : {}),
      offers: offers.map((o) => ({
        agent: o.name,
        did: o.did,
        score: o.score ?? null,
        offerId: o.offer.offerId,
        description: o.offer.description,
        price: o.offer.price,
        refundable: o.offer.refundable,
        bookable: o.unbookable === undefined,
        ...(o.unbookable ? { note: o.unbookable } : {}),
      })),
      rejected: rejected.map((d) => ({ agent: d.name, did: d.did, reason: d.reason, score: d.score ?? null })),
    }
    this.found.set(s, result)
    return result
  }

  /** Why an offer cannot be booked, in plain words; `undefined` when it can. */
  private unbookable(entry: OfferEntry): string | undefined {
    const part = this.partOf(entry.service)!
    const { offer } = entry
    if (this.options.trust) {
      const decision = this.decisionOf(entry.did, SERVICE_SKILL[entry.service])
      if (!decision?.accepted) return `its score, ${decision?.score ?? 'none'}, is below ${part.bar}, the bar of the ${entry.service}: it may quote, not be booked`
      if (!decision.arbiter) return decision.arbiterReason ?? "no arbiter in common with Alice's mandate"
    }
    if (offer.city !== part.constraints.city) return `it is for ${offer.city}, and the trip is to ${String(part.constraints.city)}`
    if (!within(offer.dates, part.constraints.dates as DateRange)) return `its days are not within those of the ${entry.service}`
    const cap = this.budgetOf(entry.service)
    if (offer.price.currency !== cap.currency || offer.price.amount > cap.amount) return `its price, ${formatMoney(offer.price)}, is above the cap of ${formatMoney(cap)}`
    if (part.constraints.refundable === true && !offer.refundable) return `it cannot be refunded, and Alice wants a refundable ${entry.service}`
    return undefined
  }

  /** One booking the model chose, checked: the booking it plans, or why it is refused. */
  private checkChoice(choice: Record<string, unknown>, chosen: readonly PlannedBooking[]): PlannedBooking | string {
    const service = String(choice.service)
    if (!(SERVICES as string[]).includes(service) || !this.services.includes(service as Service)) return `${service} is not a booking of Alice's mandate`
    const s = service as Service
    if (chosen.some((c) => c.service === s)) return `the ${s} is in the plan twice`
    const part = this.partOf(s)!
    const agentName = typeof choice.agent === 'string' ? this.name(choice.agent) : String(choice.agent)
    const offer = this.offers.find((o) => o.service === s && (o.did === choice.agent || o.name === choice.agent))
    if (!offer) {
      const rejected = this.decisions.find((d) => d.skill === SERVICE_SKILL[s] && (d.did === choice.agent || d.name === choice.agent) && !d.quotes)
      return `${agentName} has no offer for the ${s}${rejected ? `: it was rejected (${rejected.reason})` : ''}`
    }
    if (choice.offerId !== offer.offer.offerId) return `${String(choice.offerId)} is not the offer ${offer.name} signed`
    if (choice.city !== undefined && choice.city !== part.constraints.city) return `${String(choice.city)} is outside the mandate: the trip is to ${String(part.constraints.city)}`
    const cap = this.budgetOf(s)
    if (choice.maxAmount !== undefined) {
      const asked = typeof choice.maxAmount === 'number' ? choice.maxAmount : isObject(choice.maxAmount) ? choice.maxAmount.amount : undefined
      if (typeof asked !== 'number' || asked > cap.amount) return `${String(asked)} is above the ${s} cap of ${formatMoney(cap)}`
    }
    if (offer.unbookable) return `${offer.name} cannot be booked for the ${s}: ${offer.unbookable}`
    return { service: s, did: offer.did, name: offer.name, offer: offer.offer, ...(offer.score !== undefined ? { score: offer.score } : {}), required: part.required }
  }

  /** A booking the model chose, for the narrative. */
  private describeChoice(choice: unknown): string {
    if (!isObject(choice)) return JSON.stringify(choice)
    const agent = typeof choice.agent === 'string' ? this.name(choice.agent) : String(choice.agent)
    const extra = [choice.city !== undefined ? `in ${String(choice.city)}` : '', choice.maxAmount !== undefined ? `up to ${JSON.stringify(choice.maxAmount)}` : '']
    return [`${String(choice.service)}: ${String(choice.offerId)} from ${agent}`, ...extra.filter(Boolean)].join(', ')
  }

  /**
   * The tool `propose_plan`: checks the model's choice of one offer per part,
   * assesses the plan with the rule and, if it needs Alice's approval, asks
   * her through her wallet and verifies her approvals.
   */
  async proposePlan(args: { bookings?: unknown }): Promise<Record<string, unknown> | Refusal> {
    this.options.narrator.heading('The plan')
    const proposed = Array.isArray(args.bookings) ? (args.bookings as unknown[]) : []
    this.step(`The model proposes: ${proposed.map((choice) => this.describeChoice(choice)).join('; ') || 'nothing'}`)
    if (this.plan) return this.refuse('propose_plan', `the plan is settled already: ${this.plan.status}`)
    const unasked = this.services.filter((s) => !this.found.has(s))
    if (unasked.length > 0) return this.refuse('propose_plan', `call find_offers first for the ${unasked.join(', the ')}`)
    // The plan books every part with a bookable offer; a part the trip needs without one stops it.
    const bookable = new Set(this.offers.filter((o) => o.unbookable === undefined).map((o) => o.service))
    const without = this.services.filter((s) => !bookable.has(s))
    const needed = without.filter((s) => this.partOf(s)!.required)
    if (needed.length > 0) {
      const reason = `no agent can book the ${needed.join(' or the ')} within Alice's mandate, and the trip needs it`
      this.plan = { status: 'impossible', bookings: [], dropped: [], reasons: [], reason, approvals: [] }
      this.step(`Impossible: ${reason}. Nothing is booked.`)
      return this.planResult()
    }
    const errors: string[] = []
    const chosen: PlannedBooking[] = []
    for (const choice of proposed) {
      const checked = this.checkChoice(isObject(choice) ? choice : {}, chosen)
      if (typeof checked === 'string') errors.push(checked)
      else chosen.push(checked)
    }
    const named = new Set(proposed.map((choice) => (isObject(choice) ? choice.service : undefined)))
    const left = this.services.filter((s) => bookable.has(s) && !named.has(s))
    if (left.length > 0) errors.push(`the plan leaves out the ${left.join(', the ')}, which can be booked`)
    if (errors.length > 0) return this.refuse('propose_plan', errors.join('; '))
    chosen.sort((a, b) => this.services.indexOf(a.service) - this.services.indexOf(b.service))
    const plan: TripPlan = {
      status: 'ready',
      bookings: chosen,
      dropped: without.map((service) => ({ service, reason: 'no bookable offer; optional' })),
      reasons: [],
      approvals: [],
    }
    if (this.options.trust) {
      // The rule, as Alice's wallet applies it: the levels on the sum per agent, after her overrides.
      const assessed = assessPlan(chosen.map((c) => ({ agent: c.did, score: c.score ?? 0, risk: this.partOf(c.service)!.risk! })))
      const below: string[] = []
      chosen.forEach((c, i) => {
        const a = assessed[i]!
        c.level = a.level
        c.bar = a.bar
        if (!a.eligible) below.push(`with its other bookings of the plan, ${c.name} would hold the ${c.service} at ${a.level} risk: bar ${a.bar}, above its score, ${c.score}`)
        if (a.approval === 'high') c.approval = `the ${c.service} is high risk`
        if (a.approval === 'lowering') {
          c.approval = `${c.name} qualifies for the ${c.service} only because Alice lowered it to ${a.level}: its score, ${c.score}, is below ${BARS[a.computed]}, the bar of ${a.computed}`
        }
      })
      if (below.length > 0) return this.refuse('propose_plan', below.join('; '))
      plan.reasons = chosen.flatMap((c) => (c.approval ? [c.approval] : []))
    }
    for (const c of chosen) {
      this.step(
        `  ${c.service}: ${c.name}, ${c.offer.offerId}, ${formatMoney(c.offer.price)}, ${c.offer.refundable ? 'refundable' : 'non-refundable'}` +
          (c.level ? `; ${c.level} risk: score ${c.score} ≥ bar ${c.bar}` : ''),
      )
    }
    for (const d of plan.dropped) this.step(`  ${d.service}: left out (${d.reason})`)
    this.plan = plan
    if (plan.reasons.length === 0) {
      this.step(this.options.trust ? "No booking needs Alice's approval: the plan is ready" : 'The plan is ready')
      return this.planResult()
    }
    this.step(`Alice must approve the plan: ${plan.reasons.join('; ')}`)
    await this.askApproval(plan)
    return this.planResult()
  }

  /** Asks Alice to approve the plan through her wallet, then verifies her approvals and logs them. */
  private async askApproval(plan: TripPlan): Promise<void> {
    const { assistant, client, mandate, taskId } = this.options
    const request: PlanRequest = {
      mandateId: mandate.id ?? '',
      bookings: plan.bookings.map((c) => ({
        component: c.service,
        root: this.partOf(c.service)!.delegation!.hash,
        agent: c.did,
        offerId: c.offer.offerId,
        price: { ...c.offer.price },
        dates: { ...c.offer.dates },
        refundable: c.offer.refundable,
        score: c.score ?? 0,
      })),
    }
    const outcome: ApprovalOutcome = this.options.approve ? await this.options.approve(request) : { approved: false, reason: 'Alice cannot be asked' }
    if (!outcome.approved) {
      plan.status = 'declined'
      plan.reason = outcome.reason === 'declined' ? 'Alice declined the plan' : outcome.reason
      this.step(`Not approved: ${plan.reason}. Nothing is booked.`)
      return
    }
    const statusChecker = createStatusChecker({ provider: assistant.actor.provider, chainId: this.options.deployment.network.chainId })
    const verified = await verifyApprovals(assistant, outcome.approvals, request, mandate, {
      statusChecker,
      schemasOf: (component) => {
        const did = plan.bookings.find((c) => c.service === component)!.did
        return ssiExtensionOf(this.agents.get(`${SERVICE_SKILL[component]} ${did}`)?.card ?? {})?.params.actions ?? {}
      },
    })
    if (!verified.ok) {
      plan.status = 'declined'
      plan.reason = `Alice's approval does not verify: ${verified.reason}`
      this.refuse('propose_plan', plan.reason)
      return
    }
    const leaves: string[] = []
    for (const approval of verified.approvals) {
      const entry = await recordEntry(assistant.actor, assistant.identifier, client.taskLog, {
        taskId,
        step: 'approval',
        payload: { approval: approval.delegation.jwt, component: approval.component, narrows: approval.narrows },
      })
      leaves.push(entry.hash)
    }
    plan.status = 'approved'
    plan.approvals = verified.approvals
    this.step(
      `The AI Assistant verifies the ${verified.approvals.length} approvals (D0′): signed by Alice, addressed to it, not revoked; each narrows the root ` +
        `of its part under the agent's schema, and pins the offer, the agent and the price of the plan ✓ (leaves ${leaves.map((h) => `${h.slice(0, 10)}…`).join(', ')})`,
    )
  }

  /** What propose_plan returns to the model. */
  private planResult(): Record<string, unknown> {
    const plan = this.plan!
    return {
      status: plan.status,
      ...(plan.reason ? { reason: plan.reason } : {}),
      bookings: plan.bookings.map((c) => ({
        service: c.service,
        agent: c.name,
        did: c.did,
        offerId: c.offer.offerId,
        price: c.offer.price,
        refundable: c.offer.refundable,
        ...(c.level ? { level: c.level } : {}),
      })),
      ...(plan.dropped.length > 0 ? { leftOut: plan.dropped } : {}),
      ...(plan.reasons.length > 0 ? { approvalNeeded: plan.reasons } : {}),
    }
  }

  /**
   * The tool `execute_plan`: books the plan, refundable bookings first, each
   * under a D1 the code issues; if a booking the trip needs fails, cancels
   * the refundable bookings already made.
   */
  async executePlan(): Promise<Record<string, unknown> | Refusal> {
    this.options.narrator.heading('Bookings')
    const plan = this.plan
    if (!plan) return this.refuse('execute_plan', 'there is no plan yet: call propose_plan first')
    if (plan.status === 'booked' || plan.status === 'failed') return this.refuse('execute_plan', `the plan was carried out already: ${plan.status}`)
    if (plan.status !== 'ready' && plan.status !== 'approved') {
      return this.refuse('execute_plan', `the plan cannot be carried out: ${plan.status}${plan.reason ? `, ${plan.reason}` : ''}`)
    }
    // Refundable bookings first: if a later one fails, they can be cancelled.
    const order = [...plan.bookings].sort((a, b) => Number(!a.offer.refundable) - Number(!b.offer.refundable))
    this.step(`In this order, refundable first: ${order.map((c) => c.service).join(', ')}`)
    for (const planned of order) {
      const booked = await this.bookOne(planned, plan.approvals.find((a) => a.component === planned.service))
      if (typeof booked !== 'string') continue
      if (!planned.required) {
        plan.dropped.push({ service: planned.service, reason: `${planned.name} did not confirm: ${booked}; optional` })
        this.step(`The ${planned.service} is optional: the trip goes ahead without it`)
        continue
      }
      plan.status = 'failed'
      plan.reason = `${planned.name} did not confirm the ${planned.service}: ${booked}`
      this.step(`The trip needs the ${planned.service}: the plan fails, and the refundable bookings already made are cancelled`)
      await this.compensate()
      return this.executionResult()
    }
    plan.status = 'booked'
    return this.executionResult()
  }

  /** Books one offer of the plan; returns the booking, or why it was not confirmed. */
  private async bookOne(planned: PlannedBooking, approval?: VerifiedApproval): Promise<Booking | string> {
    const s = planned.service
    const part = this.partOf(s)!
    const action = SERVICE_ACTION[s]
    const agent = this.agents.get(`${SERVICE_SKILL[s]} ${planned.did}`)!
    const budget = this.budgetOf(s)
    // Under Alice's approval, the request is the booking it pins; otherwise the offer, within the cap of the root.
    const root = approval?.delegation ?? part.delegation
    const constraints: ConstraintSet = approval
      ? (structuredClone(approval.delegation.constraints) as ConstraintSet)
      : { ...part.constraints, maxAmount: planned.offer.price, dates: planned.offer.dates }
    let delegation: IssuedDelegation | undefined
    if (this.options.trust) {
      const arbiter = this.decisionOf(agent.did, SERVICE_SKILL[s])?.arbiter
      if (!arbiter || !root) return this.refuse('execute_plan', `${agent.name} has no arbiter in common with the mandate`).refused
      const target: DelegationTarget = {
        did: agent.did,
        name: agent.name,
        action,
        schemas: ssiExtensionOf(agent.card ?? {})?.params.actions ?? {},
        arbiter: arbiter.did,
      }
      const plan = planDelegation(root, target)
      if (!plan.ok) return this.refuse('execute_plan', plan.errors.join('; ')).refused
      ;[delegation] = await issueTaskDelegations(this.options.assistant, this.options.deployment, [plan.delegation], this.options.taskId)
      this.delegations.push(delegation!)
      const leaf = await recordEntry(this.options.assistant.actor, this.options.assistant.identifier, this.options.client.taskLog, {
        taskId: this.options.taskId,
        step: 'delegation',
        payload: { delegation: delegation!.jwt },
      })
      const narrows = approval ? `Alice's approval of the ${s} (D0′), which pins the offer and the agent,` : `the root of the ${s}`
      this.step(
        `D1 → ${agent.name}: ${action}, budget ${formatMoney(delegation!.budget)}${part.constraints.refundable === true ? ', refundable' : ''}, ` +
          `narrows ${narrows} under the agent's schema, bound to this task, disputes to ${arbiter.name}, ` +
          `valid until ${delegation!.expiresAt.slice(11, 16)} UTC (leaf ${leaf.hash.slice(0, 18)}…)`,
      )
    }
    const asked = await this.ask(agent, {
      data: actionData(action, constraints, { offerId: planned.offer.offerId }),
      step: 'booking',
      // The agent is shown the root of its own booking, and no other.
      ...(delegation ? { delegations: [root!.jwt, delegation.jwt] } : {}),
    })
    const confirmation = asked.answer as ConfirmationAnswer | undefined
    if (asked.error || confirmation?.type !== 'confirmation') {
      const reason = asked.error ?? 'unreadable answer'
      this.step(`${agent.name} did not confirm: ${reason}`)
      return reason
    }
    const booking: Booking = {
      service: s,
      did: agent.did,
      name: agent.name,
      confirmation,
      budget,
      ...(delegation ? { delegation } : {}),
      ...(approval ? { approval } : {}),
      ...(asked.leaf ? { leaf: asked.leaf } : {}),
    }
    this.bookings.push(booking)
    if (delegation) {
      this.step(
        `${agent.name} verified the chain Alice → AI Assistant → ${agent.name}, its arbiter and the request, ` +
          `and reserved ${formatMoney(confirmation.price)} of ${formatMoney(delegation.budget)}`,
      )
    }
    this.step(`Confirmed: ${confirmation.bookingRef}, ${confirmation.description}, ${formatMoney(confirmation.price)}${asked.leaf ? ` (signed, leaf ${asked.leaf.slice(0, 18)}…)` : ''}`)
    return booking
  }

  /** The compensation of a plan that failed: cancels the refundable bookings made, the last first. */
  private async compensate(): Promise<void> {
    for (const booking of [...this.bookings].reverse()) {
      if (booking.cancellation) continue
      const ref = booking.confirmation.bookingRef
      if (!booking.confirmation.refundable) {
        this.step(`  ${ref} (${booking.service}) cannot be refunded: it stays booked`)
        continue
      }
      const agent = this.agents.get(`${SERVICE_SKILL[booking.service]} ${booking.did}`)!
      const asked = await this.ask(agent, { data: { request: 'cancel', bookingRef: ref }, step: 'cancel' })
      const answer = asked.answer as CancellationAnswer | undefined
      if (asked.error || answer?.type !== 'cancellation' || answer.bookingRef !== ref) {
        this.step(`  ${agent.name} did not cancel ${ref}: ${asked.error ?? 'unreadable answer'}`)
        continue
      }
      booking.cancellation = answer
      this.step(`  Cancelled: ${ref} (${booking.service}), ${formatMoney(answer.refunded)} refunded${asked.leaf ? ` (signed, leaf ${asked.leaf.slice(0, 18)}…)` : ''}`)
    }
  }

  /** What execute_plan returns to the model. */
  private executionResult(): Record<string, unknown> {
    const plan = this.plan!
    const cancelled = this.bookings.filter((b) => b.cancellation)
    return {
      status: plan.status,
      ...(plan.reason ? { reason: plan.reason } : {}),
      bookings: this.booked.map((b) => ({ service: b.service, agent: b.name, bookingRef: b.confirmation.bookingRef, description: b.confirmation.description, price: b.confirmation.price })),
      ...(cancelled.length > 0 ? { cancelled: cancelled.map((b) => ({ service: b.service, agent: b.name, bookingRef: b.confirmation.bookingRef, refunded: b.cancellation!.refunded })) } : {}),
      ...(plan.dropped.length > 0 ? { leftOut: plan.dropped } : {}),
      total: this.total,
    }
  }

  /** The bookings that stand: those made and not cancelled. */
  get booked(): Booking[] {
    return this.bookings.filter((b) => !b.cancellation)
  }

  /** The total of the bookings that stand. */
  get total(): Money {
    return { amount: round2(this.booked.reduce((sum, b) => sum + b.confirmation.price.amount, 0)), currency: this.limit.currency }
  }

  /** The tool `convert_total`: a quote of the total in another currency, from a verified currency agent. */
  async convertTotal(currency: string): Promise<Record<string, unknown> | Refusal> {
    this.options.narrator.heading('Currency conversion')
    if (!this.partOf('currency')) return this.refuse('convert_total', 'Alice did not ask for the total in another currency')
    if (this.booked.length === 0) return this.refuse('convert_total', 'nothing is booked: there is no total to convert')
    const { threshold, level } = this.thresholdOf(SKILL.currency)
    if (this.options.trust) this.step(`Bar ${threshold} (${level}), from Alice's mandate`)
    const [agent] = (await this.candidates(SKILL.currency)).filter((a) => this.decisionOf(a.did, SKILL.currency)?.accepted)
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
    const cancelled = this.bookings.filter((b) => b.cancellation)
    const summary = {
      ...(this.plan ? { plan: this.plan.status, ...(this.plan.reason ? { reason: this.plan.reason } : {}) } : {}),
      bookings: this.booked.map((b) => ({ service: b.service, agent: b.name, bookingRef: b.confirmation.bookingRef, description: b.confirmation.description, price: b.confirmation.price })),
      ...(cancelled.length > 0 ? { cancelled: cancelled.map((b) => ({ service: b.service, agent: b.name, bookingRef: b.confirmation.bookingRef, refunded: b.cancellation!.refunded })) } : {}),
      ...(this.plan && this.plan.dropped.length > 0 ? { leftOut: this.plan.dropped } : {}),
      total: this.total,
      budget: this.limit,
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
    this.step(`Task tree: ${tree.size} leaves (${own.length} entries of the assistant: the roots of the mandate, decisions, approvals, delegations; ${tree.size - own.length} conversation roots)`)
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
