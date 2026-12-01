/**
 * Alice's wallet: it holds her key, and signs nothing without her consent.
 *
 * The AI Assistant asks for a mandate (D0) by sending its fields: the
 * delegate, the actions, the constraints and the validity. The wallet checks
 * them against what it knows how to show, renders them for Alice with a fixed
 * template, from the fields only and never from text written by the
 * assistant or its language model, and signs the mandate with Alice's key
 * only if she agrees. The mandate is revocable: it carries an entry of
 * Alice's on-chain status list, and the wallet can revoke it at any time.
 */
import path from 'node:path'
import {
  type ActionSchema,
  type ConstraintSet,
  constraintSetErrors,
  credentialJwt,
  DELEGATION_CREDENTIAL_TYPE,
  type DateRange,
  formatMoney,
  issueDelegation,
  jwtHash,
  type Money,
  StatusListIssuer,
  type StatusTransaction,
  type VerifiableCredential,
} from 'trust-aware-agentic-ai'
import type { WorldActor } from '../world/actors.js'
import { type Action, ACTIONS, TRIP_CONSTRAINTS } from '../world/actions.js'
import type { Deployment } from '../world/deployment.js'

/** What the AI Assistant asks Alice to sign. */
export interface MandateRequest {
  /** DID of the delegate: the AI Assistant. */
  delegate: string
  /** The actions the delegate may perform on Alice's behalf. */
  actions: Action[]
  /** Traveller, city, dates, budget and trust thresholds. */
  constraints: ConstraintSet
  /** How long the mandate is valid, in days. */
  validityDays: number
}

/** The actions the wallet knows how to describe to Alice. */
export const ACTION_LABELS: Readonly<Record<Action, string>> = {
  'flight.book': 'book flights',
  'hotel.reserve': 'reserve hotel rooms',
  'tour.book': 'book tours',
}

/** The fields a mandate must have, with their types. */
export const MANDATE_SCHEMA: ActionSchema = { constraints: { ...TRIP_CONSTRAINTS } }

export const MAX_VALIDITY_DAYS = 30

/** Text values are short and plain, so that a value cannot pass for another line of the mandate. */
const PLAIN_TEXT = /^[\p{L}\p{N}][\p{L}\p{N} .,'’()-]{0,63}$/u

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** What is wrong with an (untrusted) mandate request; empty when the wallet can show it faithfully. */
export function mandateRequestErrors(value: unknown): string[] {
  if (!isObject(value)) return ['the request must be an object']
  const errors = Object.keys(value)
    .filter((key) => !['delegate', 'actions', 'constraints', 'validityDays'].includes(key))
    .map((key) => `unknown field "${key}"`)
  if (typeof value.delegate !== 'string' || !/^did:[a-z0-9]+:\S+$/.test(value.delegate)) errors.push('delegate must be a DID')
  const actions = value.actions
  if (!Array.isArray(actions) || actions.length === 0) {
    errors.push('actions must be a non-empty list')
  } else {
    for (const action of actions) if (!ACTIONS.includes(action as Action)) errors.push(`unknown action ${JSON.stringify(action)}`)
    if (new Set(actions).size !== actions.length) errors.push('duplicate actions')
  }
  const constraints = value.constraints
  errors.push(...constraintSetErrors(MANDATE_SCHEMA, constraints).map((e) => `constraints: ${e}`))
  if (isObject(constraints)) {
    for (const field of Object.keys(MANDATE_SCHEMA.constraints)) {
      if (!Object.hasOwn(constraints, field)) errors.push(`constraints: missing "${field}"`)
    }
    for (const field of ['traveller', 'city']) {
      const text = constraints[field]
      if (typeof text === 'string' && !PLAIN_TEXT.test(text)) errors.push(`constraints: ${field} must be a short plain text`)
    }
  }
  const days = value.validityDays
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_VALIDITY_DAYS) {
    errors.push(`validityDays must be a whole number of days from 1 to ${MAX_VALIDITY_DAYS}`)
  }
  return errors
}

const DAY_MS = 24 * 3600 * 1000

function longDate(date: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${date}T00:00:00Z`),
  )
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

/**
 * The mandate as Alice reads it: a fixed template filled with the fields,
 * each formatted by code. Call it on a request without
 * {@link mandateRequestErrors} only.
 */
export function renderMandate(request: MandateRequest, view: MandateView): string[] {
  const c = request.constraints
  const dates = c.dates as DateRange
  const label = (text: string) => `  ${text.padEnd(13)}`
  const [first, ...others] = request.actions.map((action) => `${ACTION_LABELS[action]} (${action})`)
  return [
    `Mandate for ${view.delegateName}, to be signed by ${view.principal.name}`,
    `${label('From:')}${view.principal.name} (${view.principal.did})`,
    `${label('To:')}${view.delegateName} (${request.delegate})`,
    `${label('It may:')}${first}`,
    ...others.map((line) => `${label('')}${line}`),
    `${label('Traveller:')}${String(c.traveller)}`,
    `${label('City:')}${String(c.city)}`,
    `${label('Dates:')}${longDate(dates.from)} to ${longDate(dates.to)}`,
    `${label('Spending:')}at most ${formatMoney(c.maxAmount as Money)} in all`,
    `${label('Agents:')}trust score at least ${String(c.minTrustQuote)} for quotes, ${String(c.minTrustBooking)} for bookings,`,
    `${label('')}${String(c.minTrustHighValue)} for bookings above ${formatMoney(c.highValueAbove as Money)}`,
    `${label('Valid until:')}${longTime(view.expiresAt)} (${request.validityDays} day${request.validityDays === 1 ? '' : 's'})`,
    `${label('Revocable:')}yes, by ${view.principal.name}, at any time`,
  ]
}

export interface SignMandateOptions {
  /** Shows the mandate to Alice and returns her answer. */
  confirm: (lines: string[]) => Promise<boolean>
  /** The delegate's name, from Alice's address book. */
  nameOf: (did: string) => string
  now?: Date
}

/** A mandate Alice signed. */
export interface SignedMandate {
  jwt: string
  hash: string
  /** Its index in Alice's status list. */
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
 * Checks the request, shows it to Alice and, if she agrees, signs D0 with her
 * key: issuer and principal Alice, subject the delegate, with an entry of her
 * status list. Her wallet keeps a copy.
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
  const now = options.now ?? new Date()
  const expiresAt = new Date(now.getTime() + mandate.validityDays * DAY_MS)
  const lines = renderMandate(mandate, {
    principal: { name: options.nameOf(alice.identifier.did), did: alice.identifier.did },
    delegateName: options.nameOf(mandate.delegate),
    expiresAt,
  })
  if (!(await options.confirm(lines))) return { signed: false, reason: 'declined', lines }

  const statusList = aliceStatusList(alice, deployment)
  const statusIndex = statusList.allocateIndex()
  const credential = await issueDelegation(alice.actor, {
    issuer: alice.identifier.did,
    subject: mandate.delegate,
    onBehalfOf: alice.identifier.did,
    actions: [...mandate.actions],
    constraints: mandate.constraints,
    issuanceDate: now,
    expirationDate: expiresAt,
    credentialStatus: statusList.entry(statusIndex),
  })
  await alice.actor.agent.dataStoreSaveVerifiableCredential({ verifiableCredential: credential })
  const jwt = credentialJwt(credential)
  return { signed: true, jwt, hash: jwtHash(jwt), statusIndex, expiresAt: expiresAt.toISOString() }
}

/** The mandates Alice signed, from her wallet. */
export async function signedMandates(alice: WorldActor): Promise<VerifiableCredential[]> {
  const stored = await alice.actor.agent.dataStoreORMGetVerifiableCredentials()
  return stored
    .map((entry) => entry.verifiableCredential)
    .filter((vc) => [vc.type].flat().includes(DELEGATION_CREDENTIAL_TYPE) && vc.credentialSubject.onBehalfOf === alice.identifier.did)
}

/** Revokes the mandate with this hash, with a transaction on Alice's status list. */
export async function revokeMandate(
  alice: WorldActor,
  deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>,
  hash: string,
): Promise<StatusTransaction & { statusIndex: number }> {
  const mandate = (await signedMandates(alice)).find((vc) => jwtHash(credentialJwt(vc)) === hash)
  if (!mandate) throw new Error(`Alice's wallet holds no mandate with hash ${hash}`)
  const statusIndex = Number(mandate.credentialStatus?.statusListIndex)
  if (!Number.isInteger(statusIndex)) throw new Error('the mandate has no status entry')
  return { ...(await aliceStatusList(alice, deployment).revoke(statusIndex)), statusIndex }
}
