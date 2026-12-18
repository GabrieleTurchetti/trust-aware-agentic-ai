/**
 * Alice's wallet: it holds her key, and signs nothing without her consent.
 *
 * The AI Assistant asks for a mandate by sending its facts: the delegate;
 * the traveller, the city and the days of the trip; its context; its parts
 * (components), each a booking with its cap and whether it may be
 * non-refundable, or the quote of the total in another currency; and the
 * arbiters of disputes, in the assistant's order. The wallet checks them
 * against what it knows how to show, computes the level of risk of each
 * booking itself, with the rule of the library (it never takes a level from
 * the assistant), and shows Alice the facts as sentences, with a fixed
 * template filled from the fields only, never from text written by the
 * assistant or its language model. The technical details (the points, the
 * bars, the constraints) are shown on request.
 *
 * Alice may raise the level of a booking freely, or lower it after a warning
 * she confirms; both are recorded in the mandate. When she agrees, the
 * wallet signs one root delegation (D0) for each part, all at once, with her
 * key: each with its own actions and constraints (traveller, city, its days,
 * its cap as `maxAmount`, and `refundable: true` unless she accepts a
 * non-refundable booking), and signed terms for the rest: the id the roots
 * share, the part, whether the trip needs it, the arbiters, the risk and the
 * technical details. An agent thus sees the root of its own booking only.
 * The roots share one entry of Alice's on-chain status list, so that one
 * transaction revokes the whole mandate. The arbiters are shown under the
 * names of her own address book, and an arbiter it does not know is refused.
 */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  BAR_HOPS,
  BARS,
  type BookingRisk,
  bookingRisk,
  compareLevels,
  CONTEXT_FACTORS,
  type ConstraintSet,
  type ContextFactor,
  constraintValueError,
  credentialJwt,
  DELEGATION_CREDENTIAL_TYPE,
  type DateRange,
  formatMoney,
  isRiskLevel,
  issueDelegation,
  jwtHash,
  type LevelOverride,
  type MandateArbiter,
  mandateArbitersErrors,
  type Money,
  type RiskLevel,
  riskFactsErrors,
  StatusListIssuer,
  type StatusTransaction,
  type VerifiableCredential,
} from 'trust-aware-agentic-ai'
import type { WorldActor } from '../world/actors.js'
import { type Component, COMPONENT_ACTIONS, COMPONENTS, isService, type Service } from '../world/actions.js'
import type { Deployment } from '../world/deployment.js'

/** What the AI Assistant asks Alice to sign. */
export interface MandateRequest {
  /** DID of the delegate: the AI Assistant. */
  delegate: string
  traveller: string
  city: string
  /** First and last day of the trip. */
  dates: DateRange
  /** What makes every booking of the trip riskier. */
  context: ContextFactor[]
  /** The parts of the trip, each signed as a root of its own. */
  components: ComponentRequest[]
  /** How long the mandate is valid, in days. */
  validityDays: number
  /** The arbiters of disputes about the bookings, in order of preference. */
  arbiters: MandateArbiter[]
}

export interface ComponentRequest {
  component: Component
  /** The trip needs it: with no agent for it, nothing is booked. An optional part is dropped instead. */
  required: boolean
  /** Its days, within the trip's. */
  dates: DateRange
  /** Bookings: the most to spend on it, in euros. */
  cap?: Money
  /** Bookings: Alice accepts a booking that cannot be refunded. */
  nonRefundableAllowed?: boolean
}

/** What the technical details record of a part: its bar. */
export interface TechnicalTerms {
  /** The lowest agent score accepted for the part: the bar of its level, or the quote bar. */
  bar: number
  /** How many strong endorsements (0.85) the bar allows between an anchor and the agent's issuer. */
  strongEndorsements: number
  /** The bar of the level the rule computed, when Alice changed the level. */
  computedBar?: number
}

/** The signed terms of the root of one part. */
export interface RootTerms {
  /** The id the roots of one mandate share. */
  mandateId: string
  component: Component
  required: boolean
  /** Bookings: the arbiters of disputes, in order of preference. */
  arbiters?: MandateArbiter[]
  /** Bookings: the facts Alice confirmed, the points, the levels and her override. */
  risk?: BookingRisk
  technical: TechnicalTerms
}

/** The root delegation of one part, before it is signed. */
export interface PlannedRoot {
  component: Component
  actions: string[]
  constraints: ConstraintSet
  terms: RootTerms
}

/** What the wallet calls each booking, in a sentence and in the plural. */
export const NOUNS: Readonly<Record<Service, { one: string; many: string }>> = {
  flight: { one: 'flight', many: 'flights' },
  hotel: { one: 'hotel', many: 'hotels' },
  tour: { one: 'tour', many: 'tours' },
}

export const MAX_VALIDITY_DAYS = 30

/** How many changes of level Alice may ask for before signing. */
export const MAX_REVIEW_ROUNDS = 10

/** Text values are short and plain, so that a value cannot pass for another line of the mandate. */
const PLAIN_TEXT = /^[\p{L}\p{N}][\p{L}\p{N} .,'’()-]{0,63}$/u

const REQUEST_KEYS = ['delegate', 'traveller', 'city', 'dates', 'context', 'components', 'validityDays', 'arbiters']
const COMPONENT_KEYS = ['component', 'required', 'dates', 'cap', 'nonRefundableAllowed']

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const within = (inner: DateRange, outer: DateRange) => outer.from <= inner.from && inner.to <= outer.to

/** What is wrong with an (untrusted) mandate request; empty when the wallet can show it faithfully. */
export function mandateRequestErrors(value: unknown): string[] {
  if (!isObject(value)) return ['the request must be an object']
  const errors = Object.keys(value)
    .filter((key) => !REQUEST_KEYS.includes(key))
    .map((key) => `unknown field "${key}"`)
  if (typeof value.delegate !== 'string' || !/^did:[a-z0-9]+:\S+$/.test(value.delegate)) errors.push('delegate must be a DID')
  for (const field of ['traveller', 'city']) {
    if (typeof value[field] !== 'string' || !PLAIN_TEXT.test(value[field])) errors.push(`${field} must be a short plain text`)
  }
  const datesError = constraintValueError('dateRange', value.dates)
  if (datesError) errors.push(`dates: ${datesError}`)
  const context = value.context
  if (!Array.isArray(context)) errors.push('context must be a list')
  else {
    for (const factor of context) if (!CONTEXT_FACTORS.includes(factor as ContextFactor)) errors.push(`context: unknown factor ${JSON.stringify(factor)}`)
    if (new Set(context).size !== context.length) errors.push('context: a factor is listed twice')
  }
  const components = value.components
  if (!Array.isArray(components) || components.length === 0) errors.push('components must be a non-empty list')
  else {
    const names = components.map((c) => (isObject(c) ? c.component : undefined))
    if (new Set(names).size !== names.length) errors.push('a part is listed twice')
    for (const [i, entry] of components.entries()) {
      if (!isObject(entry) || !COMPONENTS.includes(entry.component as Component)) {
        errors.push(`part ${i + 1}: unknown part ${JSON.stringify(isObject(entry) ? (entry.component ?? null) : entry)}`)
        continue
      }
      const component = entry.component as Component
      const where = `${component}:`
      errors.push(...Object.keys(entry).filter((key) => !COMPONENT_KEYS.includes(key)).map((key) => `${where} unknown field "${key}"`))
      if (typeof entry.required !== 'boolean') errors.push(`${where} required must be true or false`)
      const error = constraintValueError('dateRange', entry.dates)
      if (error) errors.push(`${where} dates: ${error}`)
      else if (!datesError && !within(entry.dates as DateRange, value.dates as DateRange)) errors.push(`${where} its days are not within the trip's`)
      if (isService(component)) {
        const facts = { amount: entry.cap, nonRefundableAllowed: entry.nonRefundableAllowed, context: [] }
        errors.push(...riskFactsErrors(facts).map((e) => `${where} ${e.replace(/^amount:/, 'cap:')}`))
      } else {
        for (const key of ['cap', 'nonRefundableAllowed']) if (entry[key] !== undefined) errors.push(`${where} a quote has no ${key}`)
      }
    }
  }
  const days = value.validityDays
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_VALIDITY_DAYS) {
    errors.push(`validityDays must be a whole number of days from 1 to ${MAX_VALIDITY_DAYS}`)
  }
  errors.push(...mandateArbitersErrors(value.arbiters).map((e) => `arbiters: ${e}`))
  if (Array.isArray(value.arbiters)) {
    for (const arbiter of value.arbiters as Array<{ name?: unknown }>) {
      if (typeof arbiter?.name === 'string' && !PLAIN_TEXT.test(arbiter.name)) errors.push('arbiters: an arbiter name must be a short plain text')
    }
  }
  return errors
}

/**
 * The roots of the mandate, one per part, from the request and Alice's
 * overrides: the wallet's own computation of every level and bar. Call it
 * on a request without {@link mandateRequestErrors} only.
 */
export function plannedRoots(request: MandateRequest, mandateId: string, overrides: Partial<Record<Service, LevelOverride>> = {}): PlannedRoot[] {
  return request.components.map((c): PlannedRoot => {
    const constraints: ConstraintSet = { traveller: request.traveller, city: request.city, dates: { ...c.dates } }
    let risk: BookingRisk | undefined
    if (isService(c.component)) {
      constraints.maxAmount = { ...c.cap! }
      if (c.nonRefundableAllowed !== true) constraints.refundable = true
      risk = bookingRisk({ amount: { ...c.cap! }, nonRefundableAllowed: c.nonRefundableAllowed === true, context: [...request.context] }, overrides[c.component])
    }
    const technical: TechnicalTerms = risk
      ? { bar: BARS[risk.level], strongEndorsements: BAR_HOPS[risk.level], ...(risk.override ? { computedBar: BARS[risk.computed] } : {}) }
      : { bar: BARS.quote, strongEndorsements: BAR_HOPS.quote }
    return {
      component: c.component,
      actions: [...COMPONENT_ACTIONS[c.component]],
      constraints,
      terms: {
        mandateId,
        component: c.component,
        required: c.required,
        ...(risk ? { arbiters: request.arbiters.map((a) => ({ ...a })), risk } : {}),
        technical,
      },
    }
  })
}

const DAY_MS = 24 * 3600 * 1000

function longDate(date: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`))
}

/** Days in words, as the wallet shows them: "12 December 2026 to 14 December 2026", or "on 13 December 2026". */
export function longDays(dates: DateRange): string {
  return dates.from === dates.to ? `on ${longDate(dates.from)}` : `${longDate(dates.from)} to ${longDate(dates.to)}`
}

function longTime(time: Date): string {
  const day = longDate(time.toISOString().slice(0, 10))
  return `${day}, ${time.toISOString().slice(11, 16)} UTC`
}

export interface MandateView {
  /** Alice, as her wallet knows her. */
  principal: { name: string; did: string }
  /** The delegate's name, from Alice's own address book; never from the request. */
  delegateName: string
  expiresAt: Date
}

/** The label of a line of what the wallet shows, padded so that the values line up. */
export const lineLabel = (text: string) => `  ${text.padEnd(13)}`

/** One booking, as a sentence. */
function bookingSentence(request: MandateRequest, root: PlannedRoot): string {
  const component = request.components.find((c) => c.component === root.component)!
  const risk = root.terms.risk!
  const noun = NOUNS[root.component as Service].one
  const what = component.nonRefundableAllowed ? `A ${noun}, which may be non-refundable,` : `A refundable ${noun},`
  const days = component.dates.from === request.dates.from && component.dates.to === request.dates.to ? '' : ` ${longDays(component.dates)},`
  const optional = component.required ? '' : ' Optional: the trip goes ahead without it.'
  const override = risk.override
    ? `, ${compareLevels(risk.level, risk.computed) < 0 ? 'lowered' : 'raised'} by you from ${risk.computed}`
    : ''
  return `${what}${days} for at most ${formatMoney(component.cap!)}.${optional} Risk: ${risk.level}${override}.`
}

/**
 * The mandate as Alice reads it: a fixed template filled with the facts and
 * the levels the wallet computed, each formatted by code. Call it on a
 * request without {@link mandateRequestErrors} only.
 */
export function renderMandate(request: MandateRequest, roots: readonly PlannedRoot[], view: MandateView): string[] {
  const bookings = roots.filter((root) => isService(root.component))
  const quotes = roots.filter((root) => !isService(root.component))
  const context = request.context.map((factor) => (factor === 'lastMinute' ? 'last-minute' : 'for someone else'))
  return [
    `Mandate for ${view.delegateName}, to be signed by ${view.principal.name}`,
    `${lineLabel('From:')}${view.principal.name} (${view.principal.did})`,
    `${lineLabel('To:')}${view.delegateName} (${request.delegate})`,
    `${lineLabel('Trip:')}${request.traveller} to ${request.city}, ${longDays(request.dates)}`,
    ...bookings.map((root, i) => `${lineLabel(i === 0 ? 'Bookings:' : '')}${i + 1}. ${bookingSentence(request, root)}`),
    ...quotes.map((root, i) => {
      const optional = root.terms.required ? '' : ' Optional.'
      return `${lineLabel(i === 0 ? 'Quotes:' : '')}The total in another currency; nothing is spent.${optional}`
    }),
    ...(context.length > 0 ? [`${lineLabel('Context:')}the trip is ${context.join(' and ')}: every booking counts as riskier.`] : []),
    ...disputeLines(request.arbiters),
    `${lineLabel('Valid until:')}${longTime(view.expiresAt)} (${request.validityDays} day${request.validityDays === 1 ? '' : 's'})`,
    `${lineLabel('Revocable:')}yes, by ${view.principal.name}, at any time`,
  ]
}

/** The arbiters, in one sentence: who settles a dispute about a booking. */
function disputeLines(arbiters: readonly MandateArbiter[]): string[] {
  const [first, ...others] = arbiters
  if (!first) return []
  if (others.length === 0) return [`${lineLabel('Disputes:')}settled by ${first.name} (${first.did})`]
  return [
    `${lineLabel('Disputes:')}settled by the first of these that the agent accepts:`,
    ...arbiters.map((arbiter, i) => `${lineLabel('')}${i + 1}. ${arbiter.name} (${arbiter.did})`),
  ]
}

const showValue = (value: unknown): string =>
  constraintValueError('money', value) === undefined
    ? formatMoney(value as Money)
    : constraintValueError('dateRange', value) === undefined
      ? `${(value as DateRange).from} to ${(value as DateRange).to}`
      : String(value)

/** The technical details, shown on request: the roots, their constraints, the points and the bars. */
export function technicalDetails(roots: readonly PlannedRoot[]): string[] {
  const lines = ['Technical details', `${lineLabel('Mandate:')}${roots[0]?.terms.mandateId ?? ''}: one root delegation per part, signed together, one status entry`]
  for (const root of roots) {
    const constraints = Object.entries(root.constraints).map(([field, value]) => `${field} ${showValue(value)}`).join(', ')
    lines.push(`${lineLabel(`${root.component}:`)}${root.actions.join(', ')}; ${constraints}`)
    const { risk, technical } = root.terms
    const bar = `bar ${technical.bar} = 0.85^${technical.strongEndorsements} rounded down: at most ${technical.strongEndorsements} strong endorsement${technical.strongEndorsements === 1 ? '' : 's'} between an anchor of the assistant and the agent's issuer`
    if (!risk) {
      lines.push(`${lineLabel('')}a quote: ${bar}`)
      continue
    }
    const { amount, nonRefundable, context, total } = risk.points
    const override = risk.override ? `, ${risk.level} after your change (the rule's bar: ${technical.computedBar})` : ''
    lines.push(`${lineLabel('')}points: amount ${amount} + non-refundable ${nonRefundable} + context ${context} = ${total} → ${risk.computed}${override}; ${bar}`)
  }
  return lines
}

/** A change of the level of a booking Alice asks for. */
export interface LevelChange {
  component: Component
  level: RiskLevel
}

/** What the wallet shows Alice before she answers. */
export interface MandateReview {
  lines: string[]
  /** The technical details, for when she asks. */
  technical: string[]
  /** What the wallet says about her last answer, e.g. a change it could not make. */
  notices: string[]
}

export type ReviewAnswer = 'sign' | 'decline' | LevelChange

/**
 * The warning before Alice lowers the level of a booking, in plain words,
 * then its technical details. Its first line is recorded in the mandate.
 */
export function loweringWarning(component: Service, from: RiskLevel, to: RiskLevel): string[] {
  const { one, many } = NOUNS[component]
  return [
    `Lowering the ${one} to ${to} lets the assistant pick ${many} with weaker backing.`,
    `Technical details: the bar drops from ${BARS[from]} to ${BARS[to]}: the agent's issuer may stand ${BAR_HOPS[to]} strong endorsements ` +
      `(0.85 each) from an anchor of the assistant, instead of ${BAR_HOPS[from]}.`,
  ]
}

export interface SignMandateOptions {
  /** Shows the mandate to Alice and returns her answer: sign, decline, or a change of level. */
  review: (review: MandateReview) => Promise<ReviewAnswer>
  /** Shows the warning before a lowering and returns whether Alice confirms it. */
  confirmLowering: (warning: string[]) => Promise<boolean>
  /** The names of Alice's address book. */
  nameOf: (did: string) => string
  now?: Date
  /** The id the roots share (default a random URN). */
  mandateId?: string
}

/** The root of one part, signed. */
export interface SignedRoot {
  component: Component
  jwt: string
  hash: string
}

/** A mandate Alice signed: one root per part. */
export interface SignedMandate {
  mandateId: string
  roots: SignedRoot[]
  /** The index of Alice's status list all its roots share. */
  statusIndex: number
  expiresAt: string
}

export type MandateOutcome = ({ signed: true } & SignedMandate) | { signed: false; reason: string; lines?: string[] }

/** Alice's status list, which keeps its next index in the data folder. */
export function aliceStatusList(alice: WorldActor, deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>): StatusListIssuer {
  return new StatusListIssuer(alice.actor, alice.identifier, { chainId: deployment.network.chainId, address: deployment.contracts.statusList }, {
    stateFile: path.join(deployment.dataDir, 'alice.status-list.json'),
  })
}

/**
 * Checks the request, shows it to Alice, applies the changes of level she
 * asks for (a lowering only after she confirms its warning) and, if she
 * agrees, signs one root per part with her key: issuer and principal Alice,
 * subject the delegate, sharing one entry of her status list. Her wallet
 * keeps a copy of each.
 */
export async function signMandate(
  alice: WorldActor,
  deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>,
  request: unknown,
  options: SignMandateOptions,
): Promise<MandateOutcome> {
  const errors = mandateRequestErrors(request)
  if (errors.length > 0) return { signed: false, reason: `the wallet cannot show this request: ${errors.join('; ')}` }
  const mandate = request as MandateRequest
  // Alice reads the names of her own address book: an arbiter it does not know, or names otherwise, is refused.
  const unknown = mandate.arbiters.filter((arbiter) => options.nameOf(arbiter.did) !== arbiter.name)
  if (unknown.length > 0) {
    return { signed: false, reason: `the wallet cannot show this request: unknown arbiter ${unknown.map((a) => `"${a.name}" (${a.did})`).join(', ')}` }
  }
  const now = options.now ?? new Date()
  const expiresAt = new Date(now.getTime() + mandate.validityDays * DAY_MS)
  const mandateId = options.mandateId ?? `urn:uuid:${randomUUID()}`
  const view = { principal: { name: options.nameOf(alice.identifier.did), did: alice.identifier.did }, delegateName: options.nameOf(mandate.delegate), expiresAt }
  const overrides: Partial<Record<Service, LevelOverride>> = {}
  let notices: string[] = []
  for (let round = 0; ; round++) {
    const roots = plannedRoots(mandate, mandateId, overrides)
    const lines = renderMandate(mandate, roots, view)
    if (round >= MAX_REVIEW_ROUNDS) return { signed: false, reason: `no decision after ${MAX_REVIEW_ROUNDS} changes`, lines }
    const answer = await options.review({ lines, technical: technicalDetails(roots), notices })
    notices = []
    if (answer === 'decline') return { signed: false, reason: 'declined', lines }
    if (answer === 'sign') return { signed: true, mandateId, ...(await signRoots(alice, deployment, mandate, roots, now, expiresAt)) }
    // A change of level.
    const root = roots.find((r) => r.component === answer.component)
    const risk = root?.terms.risk
    if (!risk || !isService(answer.component) || !isRiskLevel(answer.level)) {
      notices.push(`No change: ${String(answer.component)} is not a booking of this mandate, or ${String(answer.level)} is not low, medium or high.`)
      continue
    }
    const component = answer.component
    if (answer.level === risk.computed) {
      delete overrides[component]
    } else if (compareLevels(answer.level, risk.computed) > 0) {
      overrides[component] = { from: risk.computed, to: answer.level }
    } else {
      const warning = loweringWarning(component, risk.computed, answer.level)
      if (!(await options.confirmLowering(warning))) {
        notices.push(`No change: the ${NOUNS[component].one} stays ${risk.level}.`)
        continue
      }
      overrides[component] = { from: risk.computed, to: answer.level, warning: warning[0]! }
    }
  }
}

async function signRoots(
  alice: WorldActor,
  deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>,
  mandate: MandateRequest,
  roots: readonly PlannedRoot[],
  now: Date,
  expiresAt: Date,
): Promise<Omit<SignedMandate, 'mandateId'>> {
  const statusList = aliceStatusList(alice, deployment)
  const statusIndex = statusList.allocateIndex()
  const signed: SignedRoot[] = []
  for (const root of roots) {
    const credential = await issueDelegation(alice.actor, {
      issuer: alice.identifier.did,
      subject: mandate.delegate,
      onBehalfOf: alice.identifier.did,
      actions: [...root.actions],
      constraints: root.constraints,
      terms: { ...root.terms },
      issuanceDate: now,
      expirationDate: expiresAt,
      credentialStatus: statusList.entry(statusIndex),
    })
    await alice.actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: credential })
    const jwt = credentialJwt(credential)
    signed.push({ component: root.component, jwt, hash: jwtHash(jwt) })
  }
  return { roots: signed, statusIndex, expiresAt: expiresAt.toISOString() }
}

/** The delegations Alice signed, from her wallet: the roots of her mandates, and her approvals of plans (D0′). */
export async function signedMandates(alice: WorldActor): Promise<VerifiableCredential[]> {
  const stored = await alice.actor.agent.dataStoreORMGetVerifiableCredentials()
  return stored
    .map((entry) => entry.verifiableCredential)
    .filter((vc) => [vc.type].flat().includes(DELEGATION_CREDENTIAL_TYPE) && vc.credentialSubject.onBehalfOf === alice.identifier.did)
}

/** A mandate in Alice's wallet: its roots, by the id they share, and her approvals of plans under it. */
export interface StoredMandate {
  mandateId: string
  delegate: string
  roots: Array<{ component: string; actions: string[]; hash: string }>
  /** Her approvals (D0′): each narrows a root to one booking, and shares its status entry. */
  approvals: Array<{ component: string; hash: string; narrows: string; offerId: string; agent: string }>
  statusIndex: number
  expiresAt: string
}

/** The mandates in Alice's wallet, each with its roots and her approvals, in the order she signed them. */
export async function storedMandates(alice: WorldActor): Promise<StoredMandate[]> {
  const mandates = new Map<string, StoredMandate>()
  for (const vc of await signedMandates(alice)) {
    const subject = vc.credentialSubject as {
      id?: string
      actions?: string[]
      constraints?: { offerId?: unknown; agent?: unknown }
      terms?: { mandateId?: unknown; component?: unknown; narrows?: unknown }
    }
    const hash = jwtHash(credentialJwt(vc))
    // A root without a mandate id stands alone, under its own hash.
    const mandateId = typeof subject.terms?.mandateId === 'string' ? subject.terms.mandateId : hash
    const entry = mandates.get(mandateId) ?? {
      mandateId,
      delegate: subject.id ?? '',
      roots: [],
      approvals: [],
      statusIndex: Number(vc.credentialStatus?.statusListIndex),
      expiresAt: String(vc.expirationDate),
    }
    const component = String(subject.terms?.component ?? '?')
    if (typeof subject.terms?.narrows === 'string') {
      entry.approvals.push({
        component,
        hash,
        narrows: subject.terms.narrows,
        offerId: String(subject.constraints?.offerId ?? '?'),
        agent: String(subject.constraints?.agent ?? '?'),
      })
    } else {
      entry.roots.push({ component, actions: subject.actions ?? [], hash })
    }
    mandates.set(mandateId, entry)
  }
  return [...mandates.values()]
}

/**
 * Revokes a mandate, by its id or the hash of one of its roots or approvals,
 * with one transaction on Alice's status list: its roots and her approvals
 * under it share the entry.
 */
export async function revokeMandate(
  alice: WorldActor,
  deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>,
  idOrHash: string,
): Promise<StatusTransaction & { statusIndex: number; mandateId: string; roots: number }> {
  const mandate = (await storedMandates(alice)).find(
    (m) => m.mandateId === idOrHash || m.roots.some((r) => r.hash === idOrHash) || m.approvals.some((a) => a.hash === idOrHash),
  )
  if (!mandate) throw new Error(`Alice's wallet holds no mandate ${idOrHash}`)
  if (!Number.isInteger(mandate.statusIndex)) throw new Error('the mandate has no status entry')
  const transaction = await aliceStatusList(alice, deployment).revoke(mandate.statusIndex)
  return { ...transaction, statusIndex: mandate.statusIndex, mandateId: mandate.mandateId, roots: mandate.roots.length }
}
