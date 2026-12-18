/**
 * Alice's approval of a plan (D0′), in her wallet.
 *
 * The AI Assistant asks for it when a booking of its plan is high risk, or
 * when the agent it chose qualifies only because Alice lowered the level of
 * the booking. It sends the facts of the plan: for each booking, the part,
 * the hash of the root of the part, the agent's DID, the offer, its price,
 * days and refundability, and the agent's score in the assistant's Web of
 * Trust. The wallet checks them against what it holds: each root is one of
 * Alice's, of the mandate named and for that part, valid and not revoked;
 * each booking narrows its root (the price within the cap, the days within
 * the root's, refundable where she wants it so) under the schema of the
 * action, the wallet's own copy. It computes its own reasons for asking,
 * with the rule of the library: the level of each booking on the sum per
 * agent, after Alice's override, and whether the agent's score clears the
 * bar of the level the rule computes. It shows the plan with a fixed
 * template filled from the fields only, never from text written by an
 * agent, the assistant or its language model: the agents under the names of
 * Alice's address book, the offers by their ids, the reasons in plain
 * words, and the technical details on request.
 *
 * When Alice approves, the wallet signs one D0′ per booking, with her key: a
 * root of its own (issuer and principal Alice, subject the assistant), with
 * the root's actions, the root's constraints narrowed to the booking (the
 * price as `maxAmount`, the offer's days, and the pins `offerId` and
 * `agent`), the root's expiry and its status entry (revoking the mandate
 * revokes the approvals), and terms that name the root it narrows
 * (`narrows`), the mandate, the part and the arbiters. An agent books once
 * per D0′: its hash is the key of the booking.
 */
import {
  assessPerAgent,
  BARS,
  type BookingRisk,
  type ConstraintSet,
  constraintValueError,
  credentialJwt,
  type DateRange,
  type Delegation,
  delegationNarrowingErrors,
  effectiveLevel,
  formatMoney,
  issueDelegation,
  jwtHash,
  type MandateArbiter,
  type Money,
  parseDelegation,
  type RiskLevel,
} from 'trust-aware-agentic-ai'
import type { WorldActor } from '../world/actors.js'
import { ACTION_SCHEMAS, SERVICE_ACTION, type Service, SERVICES } from '../world/actions.js'
import type { Deployment } from '../world/deployment.js'
import { aliceStatusList, lineLabel, longDays, NOUNS, type RootTerms, signedMandates } from './mandate.js'

/** One booking of the plan the AI Assistant asks Alice to approve. */
export interface PlanBooking {
  component: Service
  /** The hash of the root of its part, as Alice signed it. */
  root: string
  /** DID of the agent that made the offer. */
  agent: string
  offerId: string
  price: Money
  dates: DateRange
  refundable: boolean
  /** The agent's score in the assistant's Web of Trust: the wallet's reasons for asking depend on it. */
  score: number
}

/** What the AI Assistant asks Alice to approve. */
export interface PlanRequest {
  /** The id of the mandate the plan books under. */
  mandateId: string
  bookings: PlanBooking[]
}

/** The signed terms of an approval. */
export interface ApprovalTerms {
  /** The hash of the root it narrows. */
  narrows: string
  mandateId: string
  component: Service
  required: boolean
  /** The arbiters of the root. */
  arbiters: MandateArbiter[]
}

/** One approval Alice signed. */
export interface SignedApproval {
  component: Service
  jwt: string
  hash: string
  /** The hash of the root it narrows. */
  narrows: string
}

export type ApprovalOutcome = { approved: true; approvals: SignedApproval[] } | { approved: false; reason: string; lines?: string[] }

/** A booking of a plan, as the rule assesses it. */
export interface PlanBookingRisk {
  /** The agent's DID: the amounts count per agent. */
  agent: string
  /** Its score in the assistant's Web of Trust. */
  score: number
  /** The risk of the booking's part, as Alice's mandate records it. */
  risk: BookingRisk
}

/** What the rule gives one booking of a plan. */
export interface PlanAssessment {
  /** The level of the facts, the amount being the sum of the caps of the agent's bookings in the plan. */
  computed: RiskLevel
  /** The level after Alice's override: it sets the bar. */
  level: RiskLevel
  bar: number
  /** The agent's score clears the bar. */
  eligible: boolean
  /** Why Alice must approve the booking, if she must: it is high risk, or its agent qualifies only because she lowered the level. */
  approval?: 'high' | 'lowering'
}

/** Scores and bars are compared with this tolerance: a score equal to a bar clears it. */
export const SCORE_TOLERANCE = 1e-9

/**
 * The rule on a plan, the same for the assistant and the wallet: each
 * booking assessed on the sum per agent, after Alice's override; it needs
 * her approval when its level is high, or when its agent's score clears the
 * bar of the level only because she lowered it.
 */
export function assessPlan(bookings: readonly PlanBookingRisk[]): PlanAssessment[] {
  const computed = assessPerAgent(bookings.map((b) => ({ agent: b.agent, facts: b.risk.facts })))
  return bookings.map((booking, i) => {
    const raw = computed[i]!.level
    const level = effectiveLevel(raw, booking.risk.override)
    const bar = BARS[level]
    const eligible = booking.score + SCORE_TOLERANCE >= bar
    const approval = level === 'high' ? 'high' : eligible && booking.score + SCORE_TOLERANCE < BARS[raw] ? 'lowering' : undefined
    return { computed: raw, level, bar, eligible, ...(approval ? { approval } : {}) }
  })
}

/** The constraints of the approval of one booking: those of its root, narrowed to the booking and pinned to its offer and agent. */
export function approvalConstraints(root: Readonly<Record<string, unknown>>, booking: Pick<PlanBooking, 'agent' | 'offerId' | 'price' | 'dates'>): ConstraintSet {
  return {
    ...(structuredClone(root) as ConstraintSet),
    maxAmount: { ...booking.price },
    dates: { ...booking.dates },
    offerId: booking.offerId,
    agent: booking.agent,
  }
}

const PLAN_KEYS = ['mandateId', 'bookings']
const BOOKING_KEYS = ['component', 'root', 'agent', 'offerId', 'price', 'dates', 'refundable', 'score']

/** An offer id: short and without spaces, so that it cannot pass for another line of the plan. */
const OFFER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** What is wrong with an (untrusted) plan request; empty when the wallet can show it faithfully. */
export function planRequestErrors(value: unknown): string[] {
  if (!isObject(value)) return ['the request must be an object']
  const errors = Object.keys(value)
    .filter((key) => !PLAN_KEYS.includes(key))
    .map((key) => `unknown field "${key}"`)
  if (typeof value.mandateId !== 'string' || value.mandateId.length === 0 || value.mandateId.length > 200) errors.push('mandateId must be the id of a mandate')
  const bookings = value.bookings
  if (!Array.isArray(bookings) || bookings.length === 0) return [...errors, 'bookings must be a non-empty list']
  const parts = bookings.map((b) => (isObject(b) ? b.component : undefined))
  if (new Set(parts).size !== parts.length) errors.push('a part is listed twice')
  for (const [i, booking] of bookings.entries()) {
    if (!isObject(booking) || !SERVICES.includes(booking.component as Service)) {
      errors.push(`booking ${i + 1}: unknown part ${JSON.stringify(isObject(booking) ? (booking.component ?? null) : booking)}`)
      continue
    }
    const where = `${String(booking.component)}:`
    errors.push(...Object.keys(booking).filter((key) => !BOOKING_KEYS.includes(key)).map((key) => `${where} unknown field "${key}"`))
    if (typeof booking.root !== 'string' || booking.root.length === 0) errors.push(`${where} root must be the hash of a root`)
    if (typeof booking.agent !== 'string' || !/^did:[a-z0-9]+:\S+$/.test(booking.agent)) errors.push(`${where} agent must be a DID`)
    if (typeof booking.offerId !== 'string' || !OFFER_ID.test(booking.offerId)) errors.push(`${where} offerId must be a short id, without spaces`)
    const priceError = constraintValueError('money', booking.price)
    if (priceError) errors.push(`${where} price: ${priceError}`)
    const datesError = constraintValueError('dateRange', booking.dates)
    if (datesError) errors.push(`${where} dates: ${datesError}`)
    if (typeof booking.refundable !== 'boolean') errors.push(`${where} refundable must be true or false`)
    if (typeof booking.score !== 'number' || !Number.isFinite(booking.score) || booking.score < 0 || booking.score > 1) {
      errors.push(`${where} score must be a number from 0 to 1`)
    }
  }
  return errors
}

/** One booking of the plan, with the root it narrows and the constraints of its approval. */
interface ApprovalDraft {
  booking: PlanBooking
  root: Delegation
  terms: RootTerms
  constraints: ConstraintSet
}

/** What the wallet shows Alice before she answers. */
export interface PlanReview {
  lines: string[]
  /** The technical details, for when she asks. */
  technical: string[]
}

export interface ApprovePlanOptions {
  /** Shows the plan to Alice and returns whether she approves it. */
  review: (review: PlanReview) => Promise<boolean>
  /** The names of Alice's address book. */
  nameOf: (did: string) => string
  now?: Date
}

/** The plan as Alice reads it: a fixed template filled with the facts, and the reasons the wallet computed. */
export function renderPlan(drafts: readonly ApprovalDraft[], assessments: readonly PlanAssessment[], view: { principal: string; delegate: string; nameOf: (did: string) => string }): string[] {
  const agentName = (did: string) => {
    const name = view.nameOf(did)
    return name === did ? `an agent not in your address book (${did})` : name
  }
  const lines = [`Plan of ${view.delegate}, to be approved by ${view.principal}`]
  drafts.forEach(({ booking, terms }, i) => {
    const what = `The ${NOUNS[booking.component].one}: offer ${booking.offerId} from ${agentName(booking.agent)}`
    const how = `${formatMoney(booking.price)}, ${booking.refundable ? 'refundable' : 'non-refundable'}, ${longDays(booking.dates)}`
    const optional = terms.required ? '' : ' Optional.'
    lines.push(`${lineLabel(i === 0 ? 'Bookings:' : '')}${i + 1}. ${what}, ${how}. Risk: ${assessments[i]!.level}.${optional}`)
  })
  const total = drafts.reduce((sum, { booking }) => sum + Math.round(booking.price.amount * 100), 0) / 100
  lines.push(`${lineLabel('Total:')}${formatMoney({ amount: total, currency: drafts[0]!.booking.price.currency })}`)
  const reasons = drafts.flatMap(({ booking }, i) => {
    const { approval, level } = assessments[i]!
    const noun = NOUNS[booking.component].one
    if (approval === 'high') return [`the ${noun} is high risk.`]
    if (approval === 'lowering') return [`${agentName(booking.agent)} qualifies for the ${noun} only because you lowered it to ${level}.`]
    return []
  })
  if (reasons.length === 0) reasons.push('no booking needs it, but the assistant asks.')
  reasons.forEach((reason, i) => lines.push(`${lineLabel(i === 0 ? 'Why:' : '')}${reason.charAt(0).toUpperCase()}${reason.slice(1)}`))
  lines.push(`${lineLabel('Approving:')}lets ${view.delegate} book each offer above from its agent, at its price, once.`)
  lines.push(`${lineLabel('Revocable:')}yes, with the mandate, at any time`)
  return lines
}

/** The technical details of a plan, shown on request. */
function planDetails(drafts: readonly ApprovalDraft[], assessments: readonly PlanAssessment[]): string[] {
  const lines = ['Technical details', `${lineLabel('Plan:')}one approval (D0′) per booking: a root of its own that narrows the root of its part; one booking per approval`]
  drafts.forEach(({ booking, root, constraints }, i) => {
    const a = assessments[i]!
    lines.push(
      `${lineLabel(`${booking.component}:`)}narrows ${root.hash}: maxAmount ${formatMoney(constraints.maxAmount as Money)}, ` +
        `dates ${booking.dates.from} to ${booking.dates.to}, offerId ${booking.offerId}, agent ${booking.agent}`,
    )
    const lowered = a.level !== a.computed ? `, ${a.level} after your change (the rule's bar: ${BARS[a.computed]})` : ''
    lines.push(`${lineLabel('')}level ${a.computed} on the sum per agent${lowered}; bar ${a.bar}; the agent's score in the assistant's Web of Trust: ${booking.score}`)
  })
  return lines
}

/**
 * Checks the plan, shows it to Alice and, if she approves it, signs one
 * approval (D0′) per booking with her key. Her wallet keeps a copy of each.
 */
export async function approvePlan(
  alice: WorldActor,
  deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>,
  request: unknown,
  options: ApprovePlanOptions,
): Promise<ApprovalOutcome> {
  const errors = planRequestErrors(request)
  if (errors.length > 0) return { approved: false, reason: `the wallet cannot show this plan: ${errors.join('; ')}` }
  const plan = request as PlanRequest
  const now = options.now ?? new Date()
  // Alice's own roots, by hash: never the approvals, which narrow no further.
  const roots = new Map<string, Delegation>()
  for (const vc of await signedMandates(alice)) {
    const parsed = parseDelegation(credentialJwt(vc))
    if (parsed.ok && parsed.delegation.terms?.narrows === undefined) roots.set(parsed.delegation.hash, parsed.delegation)
  }
  const statusList = aliceStatusList(alice, deployment)
  const drafts: ApprovalDraft[] = []
  const problems: string[] = []
  for (const booking of plan.bookings) {
    const where = `the ${booking.component}:`
    const root = roots.get(booking.root)
    const terms = root?.terms as RootTerms | undefined
    if (!root || terms?.mandateId !== plan.mandateId || terms.component !== booking.component || !terms.risk) {
      problems.push(`${where} ${booking.root} is not the root of the ${booking.component} in your mandate ${plan.mandateId}`)
      continue
    }
    if (root.expiresAt <= now.getTime()) {
      problems.push(`${where} the mandate has expired`)
      continue
    }
    const index = Number(root.credential.credentialStatus?.statusListIndex)
    if (Number.isInteger(index) && (await statusList.isRevoked(index))) {
      problems.push(`${where} the mandate was revoked`)
      continue
    }
    const action = SERVICE_ACTION[booking.component]
    const constraints = approvalConstraints(root.constraints, booking)
    if (root.constraints.refundable === true && !booking.refundable) problems.push(`${where} the offer cannot be refunded, and your mandate wants it refundable`)
    const narrowing = delegationNarrowingErrors({ [action]: ACTION_SCHEMAS[action] }, action, root, { actions: [...root.actions], constraints, expiresAt: root.expiresAt })
    problems.push(...narrowing.map((e) => `${where} ${e}`))
    drafts.push({ booking, root, terms, constraints })
  }
  if (problems.length > 0) return { approved: false, reason: `the plan does not fit the mandate: ${problems.join('; ')}` }
  const assessments = assessPlan(drafts.map(({ booking, terms }) => ({ agent: booking.agent, score: booking.score, risk: terms.risk! })))
  const below = drafts.filter((_, i) => !assessments[i]!.eligible)
  if (below.length > 0) {
    const which = below.map(({ booking }) => `the ${booking.component} (score ${booking.score})`).join(', ')
    return { approved: false, reason: `the plan does not fit the mandate: the agent of ${which} does not clear the bar` }
  }
  const delegate = drafts[0]!.root.subject
  const view = { principal: options.nameOf(alice.identifier.did), delegate: options.nameOf(delegate), nameOf: options.nameOf }
  const lines = renderPlan(drafts, assessments, view)
  if (!(await options.review({ lines, technical: planDetails(drafts, assessments) }))) return { approved: false, reason: 'declined', lines }
  const approvals: SignedApproval[] = []
  for (const { booking, root, terms, constraints } of drafts) {
    const approvalTerms: ApprovalTerms = {
      narrows: root.hash,
      mandateId: plan.mandateId,
      component: booking.component,
      required: terms.required,
      arbiters: structuredClone(terms.arbiters ?? []),
    }
    const credential = await issueDelegation(alice.actor, {
      issuer: alice.identifier.did,
      subject: root.subject,
      onBehalfOf: alice.identifier.did,
      actions: [...root.actions],
      constraints,
      terms: { ...approvalTerms },
      issuanceDate: now,
      expirationDate: new Date(root.expiresAt),
      ...(root.credential.credentialStatus ? { credentialStatus: root.credential.credentialStatus } : {}),
    })
    await alice.actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: credential })
    const jwt = credentialJwt(credential)
    approvals.push({ component: booking.component, jwt, hash: jwtHash(jwt), narrows: root.hash })
  }
  return { approved: true, approvals }
}
