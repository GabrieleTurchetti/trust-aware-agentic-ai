/**
 * Delegations: a principal's mandate, narrowed at every hop.
 *
 * A `DelegationCredential` is a W3C VC 1.1 JWT, signed with ES256K by the
 * delegator (the VC issuer) and addressed to the delegate (the credential
 * subject):
 *
 * ```json
 * "credentialSubject": {
 *   "id": "<delegate DID>",
 *   "onBehalfOf": "<principal DID>",
 *   "actions": ["hotel.reserve"],
 *   "constraints": { "city": "London", "maxAmount": { "amount": 450, "currency": "EUR" } },
 *   "parent": "<base64url SHA-256 of the parent delegation's JWT>",
 *   "taskId": "<the task the delegation is valid in>",
 *   "terms": { "narrows": "<hash of the root this root narrows>" }
 * }
 * ```
 *
 * Limits go in `constraints`, which every verifier checks and narrows along
 * the chain. What is not a limit goes in the optional `terms`: a JSON object,
 * signed with the rest, that the chain rules do not narrow. The parties read
 * it. The library reads one of its keys, when it audits a request
 * (evidence.ts): with `narrows` a root names another root of the same
 * principal that it narrows, as the approval of one booking does.
 *
 * The root of a chain (D0) has no parent and is signed by the principal
 * itself: its issuer is its `onBehalfOf`. Every other link is signed by the
 * delegate of the link before it, names that link in `parent`, acts on behalf
 * of the same principal, and narrows it: actions among the parent's, an
 * expiry no later, constraints that narrow the parent's under the rules of
 * the verifier's own schema (constraints.ts). Every delegation expires, and
 * like any credential of the library it can carry a `credentialStatus`, so
 * its issuer can revoke it on-chain.
 *
 * A request made under a chain is its last step. It is signed by the issuer
 * of the last delegation (the caller the verifier authenticated with the
 * challenge), it is addressed to that delegation's subject (the verifier),
 * it names the hash of that delegation (`authorization`), and its parameters
 * form a constraint set that must narrow that delegation's, with the same
 * rules. A delegation that names a task is valid only in that task's
 * conversation: the request's task and its A2A context must be that task.
 *
 * Spending is cumulative. A {@link SpendingLedger} records what was spent
 * under each delegation; a request is refused when its amount, added to what
 * was already spent or reserved, would exceed the budget of any delegation of
 * its chain. The check reserves the amount at once (atomically, in the
 * verifier's process), the verifier confirms it when the action succeeds and
 * releases it when it fails.
 */
import type { CredentialStatusReference, DIDDocument, VerifiableCredential } from '@veramo/core-types'
import { decodeCredentialToObject, extractIssuer } from '@veramo/utils'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Actor } from './actor.js'
import {
  ACTION_ID_PATTERN,
  type ActionSchemas,
  type ConstraintSet,
  constraintSetErrors,
  constraintValueError,
  formatMoney,
  type Money,
  narrowingErrors,
} from './constraints.js'
import { CREDENTIALS_CONTEXT, credentialJwt, jwtHash } from './credentials.js'
import type { CheckResult } from './events.js'
import { resolveDidDocument } from './identity.js'
import { fromBase64url, signedWithKeyOf } from './jws.js'
import { REASON, type StatusChecker } from './verification.js'

export const DELEGATION_CREDENTIAL_TYPE = 'DelegationCredential'

/** Default validity of a delegation: one hour, never beyond its parent's. */
export const DEFAULT_DELEGATION_TTL_MS = 60 * 60 * 1000

/** Longest chain a verifier accepts by default, root included. */
export const DEFAULT_MAX_DELEGATION_DEPTH = 3

/** The constraint that holds a delegation's budget, and a request's amount. */
export const BUDGET_FIELD = 'maxAmount'

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// ---------------------------------------------------------------------------
// Issuing and reading delegations
// ---------------------------------------------------------------------------

export interface DelegationInput {
  /** DID of the delegator; it must be managed by the issuing actor. */
  issuer: string
  /** DID of the delegate. */
  subject: string
  /** DID of the principal, on whose behalf every link of the chain acts. */
  onBehalfOf: string
  /** Action ids the delegate may perform, e.g. `hotel.reserve`. */
  actions: string[]
  /** Field → value, narrowed under the rules of the verifiers' schemas. */
  constraints: ConstraintSet
  /** The delegation this one narrows; absent for the root, which the principal signs. */
  parent?: VerifiableCredential | string
  /** The task the delegation is valid in. */
  taskId?: string
  /** What is not a limit, e.g. whether the task can go ahead without the action: signed, never narrowed by the chain rules. */
  terms?: DelegationTerms
  issuanceDate?: Date
  /** Defaults to one hour after the issuance date, or the parent's expiry if sooner. */
  expirationDate?: Date
  credentialStatus?: CredentialStatusReference
}

/** The signed terms of a delegation: a JSON object. */
export type DelegationTerms = Record<string, unknown>

/** A delegation read from its signed JWT. */
export interface Delegation {
  jwt: string
  /** base64url SHA-256 of the JWT: what a child names as `parent`, and a request as `authorization`. */
  hash: string
  /** The delegator. */
  issuer: string
  /** The delegate. */
  subject: string
  /** The principal. */
  onBehalfOf: string
  actions: string[]
  /** As signed: checked against a verifier's schema by {@link verifyDelegationChain}. */
  constraints: Record<string, unknown>
  parent?: string
  taskId?: string
  /** As signed; absent when the delegation has none. */
  terms?: DelegationTerms
  /** Start of validity (`nbf`), ms since the epoch. */
  issuedAt: number
  /** End of validity (`exp`), ms since the epoch. */
  expiresAt: number
  credential: VerifiableCredential
}

export type DelegationParse = { ok: true; delegation: Delegation } | { ok: false; reason: string }

/**
 * Reads a delegation from a JWT, or explains why it is not a well-formed
 * one. The fields are taken from the signed payload only; the signature is
 * not checked here.
 */
export function parseDelegation(jwt: string): DelegationParse {
  let credential: VerifiableCredential
  let payload: { nbf?: unknown; exp?: unknown }
  try {
    credential = decodeCredentialToObject(jwt)
    payload = JSON.parse(fromBase64url(jwt.split('.')[1] ?? '').toString('utf8')) as typeof payload
  } catch {
    return { ok: false, reason: 'not a credential' }
  }
  const types = Array.isArray(credential.type) ? credential.type : [credential.type]
  if (!types.includes(DELEGATION_CREDENTIAL_TYPE)) return { ok: false, reason: 'not a delegation' }
  const subject = credential.credentialSubject as Record<string, unknown>
  if (!isString(subject.id)) return { ok: false, reason: 'delegation without a delegate' }
  if (!isString(subject.onBehalfOf)) return { ok: false, reason: 'delegation without a principal (onBehalfOf)' }
  const actions = subject.actions
  if (!Array.isArray(actions) || actions.length === 0 || !actions.every((a) => typeof a === 'string' && ACTION_ID_PATTERN.test(a))) {
    return { ok: false, reason: 'delegation without valid actions' }
  }
  if (!isObject(subject.constraints)) return { ok: false, reason: 'delegation without constraints' }
  if (subject.parent !== undefined && !isString(subject.parent)) return { ok: false, reason: 'invalid parent reference' }
  if (subject.taskId !== undefined && !isString(subject.taskId)) return { ok: false, reason: 'invalid task id' }
  if (subject.terms !== undefined && !isObject(subject.terms)) return { ok: false, reason: 'invalid terms' }
  if (typeof payload.nbf !== 'number') return { ok: false, reason: 'delegation without issuance date' }
  if (typeof payload.exp !== 'number') return { ok: false, reason: 'delegation without expiry' }
  return {
    ok: true,
    delegation: {
      jwt,
      hash: jwtHash(jwt),
      issuer: extractIssuer(credential, { removeParameters: true }),
      subject: subject.id,
      onBehalfOf: subject.onBehalfOf,
      actions: [...actions] as string[],
      constraints: subject.constraints,
      ...(subject.parent !== undefined ? { parent: subject.parent as string } : {}),
      ...(subject.taskId !== undefined ? { taskId: subject.taskId as string } : {}),
      ...(subject.terms !== undefined ? { terms: subject.terms as DelegationTerms } : {}),
      issuedAt: payload.nbf * 1000,
      expiresAt: payload.exp * 1000,
      credential,
    },
  }
}

function parentOf(input: DelegationInput): Delegation | undefined {
  if (input.parent === undefined) return undefined
  const parsed = parseDelegation(credentialJwt(input.parent))
  if (!parsed.ok) throw new Error(`invalid delegation: the parent is not a delegation (${parsed.reason})`)
  return parsed.delegation
}

/**
 * Issues a `DelegationCredential` signed by the delegator's controller key.
 * It refuses what no verifier would accept: a root not signed by the
 * principal, a link not signed by its parent's delegate, other principals,
 * actions or an expiry beyond the parent's. The constraints are narrowed
 * under the verifiers' schemas, which the delegator checks with
 * {@link delegationNarrowingErrors} before issuing.
 */
export async function issueDelegation(delegator: Actor, input: DelegationInput): Promise<VerifiableCredential> {
  const errors: string[] = []
  const { actions } = input
  if (!Array.isArray(actions) || actions.length === 0) errors.push('it needs at least one action')
  else if (!actions.every((a) => ACTION_ID_PATTERN.test(a))) errors.push(`invalid action id in ${JSON.stringify(actions)}`)
  else if (new Set(actions).size !== actions.length) errors.push('duplicate actions')
  if (!isObject(input.constraints)) errors.push('constraints must be an object')
  if (input.taskId !== undefined && !isString(input.taskId)) errors.push('the task id must be a non-empty string')
  if (input.terms !== undefined && !isObject(input.terms)) errors.push('terms must be an object')
  const parent = parentOf(input)
  const issuanceDate = input.issuanceDate ?? new Date()
  let expirationDate = input.expirationDate ?? new Date(issuanceDate.getTime() + DEFAULT_DELEGATION_TTL_MS)
  if (!parent) {
    if (input.issuer !== input.onBehalfOf) errors.push('the root of a chain must be signed by the principal (issuer = onBehalfOf)')
  } else {
    if (parent.subject !== input.issuer) errors.push(`only the delegate of the parent (${parent.subject}) can delegate it further`)
    if (parent.onBehalfOf !== input.onBehalfOf) errors.push(`the parent acts on behalf of ${parent.onBehalfOf}`)
    const extra = (actions ?? []).filter((a) => !parent.actions.includes(a))
    if (extra.length > 0) errors.push(`actions beyond the parent's: ${extra.join(', ')}`)
    if (input.expirationDate === undefined && expirationDate.getTime() > parent.expiresAt) expirationDate = new Date(parent.expiresAt)
    if (expirationDate.getTime() > parent.expiresAt) errors.push('it would expire after its parent')
  }
  if (errors.length > 0) throw new Error(`invalid delegation: ${errors.join('; ')}`)
  return delegator.agent.createVerifiableCredential({
    credential: {
      '@context': [CREDENTIALS_CONTEXT],
      type: ['VerifiableCredential', DELEGATION_CREDENTIAL_TYPE],
      issuer: { id: input.issuer },
      issuanceDate: issuanceDate.toISOString(),
      expirationDate: expirationDate.toISOString(),
      credentialSubject: {
        id: input.subject,
        onBehalfOf: input.onBehalfOf,
        actions: [...actions],
        constraints: structuredClone(input.constraints),
        ...(parent ? { parent: parent.hash } : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.terms !== undefined ? { terms: structuredClone(input.terms) } : {}),
      },
      ...(input.credentialStatus ? { credentialStatus: input.credentialStatus } : {}),
    },
    proofFormat: 'jwt',
  })
}

/**
 * What keeps a child delegation (or a request) from narrowing its parent for
 * one action, under the verifier's schema of that action; empty when it
 * narrows it. Delegators run it before issuing, with the schema the
 * delegate's Agent Card publishes; verifiers run it on every link.
 */
export function delegationNarrowingErrors(
  schemas: ActionSchemas,
  action: string,
  parent: Pick<Delegation, 'actions' | 'constraints' | 'expiresAt'>,
  child: { actions: string[]; constraints: unknown; expiresAt?: number },
): string[] {
  const schema = Object.hasOwn(schemas, action) ? schemas[action] : undefined
  if (!schema) return [`no schema for the action "${action}"`]
  const errors: string[] = []
  const extra = child.actions.filter((a) => !parent.actions.includes(a))
  if (extra.length > 0) errors.push(`actions beyond the parent's: ${extra.join(', ')}`)
  if (child.expiresAt !== undefined && child.expiresAt > parent.expiresAt) errors.push('expires after its parent')
  errors.push(...narrowingErrors(schema, parent.constraints, child.constraints))
  return errors
}

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

const toMicros = (amount: number) => Math.round(amount * 1_000_000)
const fromMicros = (micros: number) => micros / 1_000_000

/**
 * Whether the budgets of sibling delegations fit in their parent's: the sum
 * of the children's `field` (money) must not exceed the parent's. Empty when
 * they fit. A child without the field is unbounded, so it never fits.
 */
export function siblingBudgetErrors(parent: Record<string, unknown>, children: Array<Record<string, unknown>>, field = BUDGET_FIELD): string[] {
  const limitError = constraintValueError('money', parent[field])
  if (limitError) return [`the parent has no budget in "${field}": ${limitError}`]
  const limit = parent[field] as Money
  const errors: string[] = []
  let total = 0
  children.forEach((child, i) => {
    const error = constraintValueError('money', child[field])
    if (error) errors.push(`child ${i}: no budget in "${field}": ${error}`)
    else if ((child[field] as Money).currency !== limit.currency) errors.push(`child ${i}: budget in ${(child[field] as Money).currency}, the parent's in ${limit.currency}`)
    else total += toMicros((child[field] as Money).amount)
  })
  if (errors.length === 0 && total > toMicros(limit.amount)) {
    errors.push(`the budgets sum to ${formatMoney({ amount: fromMicros(total), currency: limit.currency })}, above the parent's ${formatMoney(limit)}`)
  }
  return errors
}

/** A budget to spend under: the delegation's hash and its limit. */
export interface BudgetLimit {
  delegation: string
  limit: Money
}

/** Where a budget stands. */
export interface BudgetStatus extends BudgetLimit {
  spent: Money
  reserved: Money
}

/** Money set aside under one or more budgets until the action ends. */
export interface SpendingReservation {
  id: string
  amount: Money
  /** Hashes of the delegations whose budgets hold it. */
  delegations: string[]
}

export type SpendingCheck =
  | { ok: true; reservation: SpendingReservation; budgets: BudgetStatus[] }
  | { ok: false; reason: string; message: string; budgets: BudgetStatus[] }

interface BudgetState {
  currency: string
  /** Confirmed spending. */
  spent: number
  /** Reservation id → amount. */
  reservations: Record<string, number>
}

export interface SpendingLedgerOptions {
  /**
   * JSON file where the ledger is kept, rewritten after every change, so
   * that spending survives a restart. Without it, the ledger lives in memory.
   * One process owns the file.
   */
  stateFile?: string
}

/**
 * What a verifier has spent under each delegation it acts under. Every
 * method is synchronous: in the single thread of the verifier's process, a
 * reservation is checked and recorded in one step, so two concurrent
 * requests cannot both fit in the same remaining budget. A reservation left
 * open by a crash keeps counting against the budget: the ledger cannot know
 * whether the action took place.
 */
export class SpendingLedger {
  private readonly budgets: Map<string, BudgetState>

  constructor(private readonly options: SpendingLedgerOptions = {}) {
    this.budgets = new Map()
    const file = options.stateFile
    if (file && existsSync(file)) {
      const state = JSON.parse(readFileSync(file, 'utf8')) as { budgets?: Record<string, BudgetState> }
      for (const [delegation, budget] of Object.entries(state.budgets ?? {})) this.budgets.set(delegation, budget)
    }
  }

  /** Where the budget of a delegation stands. */
  status(budget: BudgetLimit): BudgetStatus {
    const state = this.budgets.get(budget.delegation)
    const currency = state?.currency ?? budget.limit.currency
    const reserved = Object.values(state?.reservations ?? {}).reduce((sum, amount) => sum + toMicros(amount), 0)
    return {
      ...budget,
      spent: { amount: state?.spent ?? 0, currency },
      reserved: { amount: fromMicros(reserved), currency },
    }
  }

  /**
   * Reserves `amount` under every budget given, if it fits in each of them
   * with what was already spent or reserved; otherwise reserves nothing.
   */
  reserve(amount: Money, budgets: BudgetLimit[]): SpendingCheck {
    const statuses = budgets.map((budget) => this.status(budget))
    const amountError = constraintValueError('money', amount)
    if (amountError) return { ok: false, reason: REASON.constraintsInvalid, message: `amount: ${amountError}`, budgets: statuses }
    for (const status of statuses) {
      if (status.limit.currency !== amount.currency || status.spent.currency !== amount.currency) {
        return {
          ok: false,
          reason: REASON.currencyMismatch,
          message: `${formatMoney(amount)} cannot be spent under a budget in ${status.limit.currency}`,
          budgets: statuses,
        }
      }
      const committed = toMicros(status.spent.amount) + toMicros(status.reserved.amount)
      if (committed + toMicros(amount.amount) > toMicros(status.limit.amount)) {
        return {
          ok: false,
          reason: REASON.budgetExceeded,
          message:
            `${formatMoney(amount)} more would exceed the budget of ${formatMoney(status.limit)} ` +
            `(${formatMoney(status.spent)} spent, ${formatMoney(status.reserved)} reserved)`,
          budgets: statuses,
        }
      }
    }
    const id = randomUUID()
    for (const { delegation, limit } of budgets) {
      const state = this.budgets.get(delegation) ?? { currency: limit.currency, spent: 0, reservations: {} }
      state.reservations[id] = amount.amount
      this.budgets.set(delegation, state)
    }
    this.save()
    return { ok: true, reservation: { id, amount: { ...amount }, delegations: budgets.map((b) => b.delegation) }, budgets: statuses }
  }

  /** The action succeeded: the reserved amount (or the lower amount actually spent) is spent. */
  confirm(reservation: SpendingReservation | string, spent?: Money): void {
    const id = typeof reservation === 'string' ? reservation : reservation.id
    for (const state of this.holding(id)) {
      const reserved = state.reservations[id]!
      const amount = spent && spent.currency === state.currency ? Math.min(spent.amount, reserved) : reserved
      state.spent = fromMicros(toMicros(state.spent) + toMicros(amount))
      delete state.reservations[id]
    }
    this.save()
  }

  /** The action failed: the reserved amount is free again. */
  release(reservation: SpendingReservation | string): void {
    const id = typeof reservation === 'string' ? reservation : reservation.id
    for (const state of this.holding(id)) delete state.reservations[id]
    this.save()
  }

  private holding(id: string): BudgetState[] {
    return [...this.budgets.values()].filter((state) => Object.hasOwn(state.reservations, id))
  }

  private save(): void {
    const file = this.options.stateFile
    if (!file) return
    mkdirSync(dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify({ budgets: Object.fromEntries(this.budgets) }, null, 2) + '\n')
    renameSync(temporary, file)
  }
}

// ---------------------------------------------------------------------------
// Verifying a request made under a chain
// ---------------------------------------------------------------------------

/** A delegated action asked for in a request. */
export interface ActionRequest {
  action: string
  /** The request's parameters, as a constraint set (e.g. `maxAmount`: the most it may spend). */
  constraints: Record<string, unknown>
  /** The whole data of the part, e.g. with the offer being booked. */
  data: Record<string, unknown>
}

/**
 * The delegated action a request asks for, from the (untrusted) parts of its
 * message: the first data part with a string `action` and an object
 * `constraints`.
 */
export function actionRequestOf(parts: unknown): ActionRequest | undefined {
  for (const part of Array.isArray(parts) ? (parts as unknown[]) : []) {
    if (!isObject(part) || part.kind !== 'data' || !isObject(part.data)) continue
    const { action, constraints } = part.data
    if (typeof action === 'string' && isObject(constraints)) return { action, constraints, data: part.data }
  }
  return undefined
}

/** A request to act under a delegation chain, as the verifier received and authenticated it. */
export interface DelegatedRequest {
  /** The DID that signed the request: the caller the verifier authenticated. */
  signer: string
  /** The verifier's DID: the subject of the last delegation. */
  audience: string
  /** The action asked for, e.g. `hotel.reserve`. */
  action: string
  /** The request's parameters, as a constraint set (e.g. `maxAmount` is the most it may spend). */
  constraints: unknown
  /** The task, as signed in the request. */
  taskId?: string
  /** The A2A context the request arrived in. */
  contextId?: string
  /** The hash of the last delegation, as signed in the request. */
  authorization?: string
}

/**
 * How a verifier checks delegations. By default as they stand now; an audit
 * checks a past request, with the keys and the time of the request.
 */
export interface DelegationCheckOptions {
  /**
   * Reads the status bits; required for delegations with a status entry.
   * With `false` revocation is not checked: a status bit tells whether a
   * delegation is revoked now, not whether it was when a past request was made.
   */
  statusChecker?: StatusChecker | false
  /**
   * The DID document that must list the key of a delegation's signature, by
   * the DID of its issuer, e.g. as it was at the block of an anchor
   * (`resolveDidDocumentAt`). By default, the issuer's current document.
   */
  documentOf?: (did: string) => Promise<DIDDocument>
  /** Tolerated clock difference for the start of validity, in seconds (default 30). */
  clockSkewSeconds?: number
  /** When the delegations must be valid, ms since the epoch (default: now). */
  now?: number
}

export interface VerifyDelegationOptions extends DelegationCheckOptions {
  /** The verifier's own action schemas, as its Agent Card publishes them: the rules come from here only. */
  schemas: ActionSchemas
  /** Longest accepted chain, root included (default {@link DEFAULT_MAX_DELEGATION_DEPTH}). */
  maxDepth?: number
  /** The last delegation must name a task (default `true`). */
  requireTaskId?: boolean
}

export interface DelegationVerification extends CheckResult {
  /** The verified chain, root first, when accepted. */
  chain?: Delegation[]
  /** The principal on whose behalf the request is made, when accepted. */
  principal?: string
}

/**
 * Verifies the signature of a delegation JWT, then reads it. The key is the
 * issuer's current one or, with `documentOf`, one that this document lists.
 */
export async function verifyDelegationSignature(
  verifier: Actor,
  jwt: string,
  options: Pick<DelegationCheckOptions, 'documentOf'> = {},
): Promise<{ ok: true; delegation: Delegation } | { ok: false; reason: string; message: string }> {
  if (options.documentOf) {
    const parsed = parseDelegation(jwt)
    if (!parsed.ok) return { ok: false, reason: REASON.delegationInvalid, message: parsed.reason }
    const { issuer } = parsed.delegation
    let document: DIDDocument
    try {
      document = await options.documentOf(issuer)
    } catch (e) {
      return { ok: false, reason: REASON.resolution, message: (e as Error).message }
    }
    if (signedWithKeyOf(document, jwt)) return parsed
    return { ok: false, reason: REASON.delegationSignature, message: `not signed with a key of the document of ${issuer}` }
  }
  let verified = false
  try {
    const result = await verifier.agent.verifyCredential({
      credential: jwt,
      policies: { credentialStatus: false, expirationDate: false, issuanceDate: false },
    })
    verified = result.verified
  } catch {
    verified = false
  }
  if (!verified) return { ok: false, reason: REASON.delegationSignature, message: 'the signature does not verify with the issuer\'s key' }
  const parsed = parseDelegation(jwt)
  return parsed.ok ? parsed : { ok: false, reason: REASON.delegationInvalid, message: parsed.reason }
}

type LinkFailure = { reason: string; details: Record<string, unknown> }

/** The first link that is not valid at `now`, if any. */
function validityFailure(links: Delegation[], now: number, skewMs: number): LinkFailure | undefined {
  for (const [link, delegation] of links.entries()) {
    if (delegation.issuedAt > now + skewMs) {
      return { reason: REASON.delegationNotYetValid, details: { link, issuedAt: new Date(delegation.issuedAt).toISOString() } }
    }
    if (delegation.expiresAt <= now) {
      return { reason: REASON.delegationExpired, details: { link, expiresAt: new Date(delegation.expiresAt).toISOString() } }
    }
  }
  return undefined
}

/** The first link that is revoked, or whose status cannot be read, if any; none when the check is off (`false`). */
async function statusFailure(verifier: Actor, links: Delegation[], statusChecker: StatusChecker | false | undefined): Promise<LinkFailure | undefined> {
  if (statusChecker === false) return undefined
  for (const [link, delegation] of links.entries()) {
    if (!delegation.credential.credentialStatus) continue
    if (!statusChecker) return { reason: REASON.statusUnavailable, details: { link, credentialStatus: delegation.credential.credentialStatus } }
    try {
      const status = await statusChecker(delegation.credential, await resolveDidDocument(verifier, delegation.issuer))
      if (status.revoked) return { reason: REASON.delegationRevoked, details: { link, ...status.details } }
    } catch (e) {
      return { reason: REASON.statusUnavailable, details: { link, message: (e as Error).message } }
    }
  }
  return undefined
}

/** A short description of a link, for decisions and logs. */
function describe(link: Delegation) {
  return {
    issuer: link.issuer,
    subject: link.subject,
    hash: link.hash,
    actions: link.actions,
    expiresAt: new Date(link.expiresAt).toISOString(),
    ...(link.taskId !== undefined ? { taskId: link.taskId } : {}),
  }
}

/**
 * Verifies a request made under a delegation chain, root first, with the
 * verifier's own schemas. In order:
 *
 * 1. the chain is present and not longer than `maxDepth`;
 * 2. every link is a delegation signed with its issuer's current key (or a
 *    key of `documentOf`), valid now (or at `now`);
 * 3. the root is signed by the principal (issuer = `onBehalfOf`); every other
 *    link names the link before it as `parent`, is signed by its delegate and
 *    acts for the same principal;
 * 4. the last delegation is addressed to the verifier, the request is signed
 *    by its issuer and names it in `authorization`;
 * 5. the last delegation names a task (unless `requireTaskId` is false), and
 *    every link that names one is used in that task: the request's task and
 *    its A2A context;
 * 6. the verifier executes the action; every link's constraints are known to
 *    its schema and well typed; every link narrows the one before it
 *    (actions, expiry, constraints);
 * 7. the action is delegated by the last delegation, and the request's
 *    parameters narrow its constraints;
 * 8. no link is revoked (unless `statusChecker` is `false`).
 *
 * Spending is checked separately, see {@link authorizeDelegatedRequest}.
 */
export async function verifyDelegationChain(
  verifier: Actor,
  chain: unknown,
  request: DelegatedRequest,
  options: VerifyDelegationOptions,
): Promise<DelegationVerification> {
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  const fail = (reason: string, details: Record<string, unknown> = {}): DelegationVerification => ({
    ok: false,
    reason,
    durationMs: elapsed(),
    details: { action: request.action, ...details },
  })
  const now = options.now ?? Date.now()
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DELEGATION_DEPTH

  // 1. Shape.
  if (!Array.isArray(chain) || chain.length === 0 || !chain.every(isString)) return fail(REASON.delegationMissing)
  if (chain.length > maxDepth) return fail(REASON.delegationTooLong, { length: chain.length, maxDepth })

  // 2. Signatures and validity periods.
  const links: Delegation[] = []
  for (const [link, jwt] of chain.entries()) {
    const signed = await verifyDelegationSignature(verifier, jwt, options)
    if (!signed.ok) return fail(signed.reason, { link, message: signed.message })
    links.push(signed.delegation)
  }
  const invalid = validityFailure(links, now, (options.clockSkewSeconds ?? 30) * 1000)
  if (invalid) return fail(invalid.reason, invalid.details)

  // 3. Structure.
  const root = links[0]!
  if (root.parent !== undefined) {
    return fail(REASON.delegationBroken, { link: 0, message: 'the first delegation names a parent: the chain does not start at its root' })
  }
  if (root.issuer !== root.onBehalfOf) {
    return fail(REASON.delegationRoot, { link: 0, issuer: root.issuer, onBehalfOf: root.onBehalfOf })
  }
  for (let link = 1; link < links.length; link++) {
    const [parent, child] = [links[link - 1]!, links[link]!]
    const message =
      child.parent !== parent.hash
        ? `delegation ${link} does not name delegation ${link - 1} as its parent`
        : child.issuer !== parent.subject
          ? `delegation ${link} is signed by ${child.issuer}, not by ${parent.subject}, the delegate of delegation ${link - 1}`
          : child.onBehalfOf !== root.onBehalfOf
            ? `delegation ${link} acts on behalf of ${child.onBehalfOf}, the chain on behalf of ${root.onBehalfOf}`
            : undefined
    if (message) return fail(REASON.delegationBroken, { link, message })
  }

  // 4. The request and its delegation.
  const leaf = links.at(-1)!
  if (leaf.subject !== request.audience) return fail(REASON.delegationAudience, { delegate: leaf.subject, audience: request.audience })
  if (request.signer !== leaf.issuer) return fail(REASON.delegationSigner, { signer: request.signer, delegator: leaf.issuer })
  if (request.authorization !== leaf.hash) {
    return fail(REASON.delegationAuthorization, { authorization: request.authorization ?? null, delegation: leaf.hash })
  }

  // 5. The task.
  if ((options.requireTaskId ?? true) && leaf.taskId === undefined) return fail(REASON.delegationNoTask, { link: links.length - 1 })
  for (const [link, delegation] of links.entries()) {
    if (delegation.taskId === undefined) continue
    if (request.taskId !== delegation.taskId || request.contextId !== delegation.taskId) {
      return fail(REASON.delegationTask, {
        link,
        taskId: delegation.taskId,
        requestTaskId: request.taskId ?? null,
        contextId: request.contextId ?? null,
      })
    }
  }

  // 6. Every link, under the verifier's schema of the action.
  const schema = Object.hasOwn(options.schemas, request.action) ? options.schemas[request.action] : undefined
  if (!schema) return fail(REASON.actionUnknown, { actions: Object.keys(options.schemas) })
  for (const [link, delegation] of links.entries()) {
    const errors = constraintSetErrors(schema, delegation.constraints)
    if (errors.length > 0) return fail(REASON.constraintsInvalid, { link, errors })
  }
  for (let link = 1; link < links.length; link++) {
    const errors = delegationNarrowingErrors(options.schemas, request.action, links[link - 1]!, links[link]!)
    if (errors.length > 0) return fail(REASON.delegationWidens, { link, errors })
  }

  // 7. The request.
  if (!leaf.actions.includes(request.action)) return fail(REASON.actionNotDelegated, { delegated: leaf.actions })
  const mistyped = constraintSetErrors(schema, request.constraints)
  if (mistyped.length > 0) return fail(REASON.constraintsInvalid, { link: 'request', errors: mistyped })
  const outside = narrowingErrors(schema, leaf.constraints, request.constraints)
  if (outside.length > 0) return fail(REASON.requestOutsideDelegation, { errors: outside })

  // 8. Revocation.
  const revoked = await statusFailure(verifier, links, options.statusChecker)
  if (revoked) return fail(revoked.reason, revoked.details)

  return {
    ok: true,
    reason: REASON.delegationVerified,
    durationMs: elapsed(),
    details: { action: request.action, principal: root.onBehalfOf, chain: links.map(describe) },
    chain: links,
    principal: root.onBehalfOf,
  }
}

export interface VerifyMandateOptions extends DelegationCheckOptions {
  /** The DID the mandate must be addressed to: the verifier's own. */
  delegate: string
}

/**
 * Verifies a mandate received from a principal, before acting on it or
 * delegating it further: a root delegation (no parent), signed by the
 * principal itself (issuer = `onBehalfOf`) with its current key, addressed to
 * `delegate`, valid now and not revoked. An audit checks a past one, with
 * {@link DelegationCheckOptions}.
 */
export async function verifyMandate(verifier: Actor, mandate: unknown, options: VerifyMandateOptions): Promise<DelegationVerification> {
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  const fail = (reason: string, details: Record<string, unknown> = {}): DelegationVerification => ({
    ok: false,
    reason,
    durationMs: elapsed(),
    details,
  })
  if (!isString(mandate)) return fail(REASON.delegationMissing)
  const signed = await verifyDelegationSignature(verifier, mandate, options)
  if (!signed.ok) return fail(signed.reason, { message: signed.message })
  const root = signed.delegation
  const invalid = validityFailure([root], options.now ?? Date.now(), (options.clockSkewSeconds ?? 30) * 1000)
  if (invalid) return fail(invalid.reason, invalid.details)
  if (root.parent !== undefined) return fail(REASON.delegationBroken, { message: 'a mandate has no parent' })
  if (root.issuer !== root.onBehalfOf) return fail(REASON.delegationRoot, { issuer: root.issuer, onBehalfOf: root.onBehalfOf })
  if (root.subject !== options.delegate) return fail(REASON.delegationAudience, { delegate: root.subject, audience: options.delegate })
  const revoked = await statusFailure(verifier, [root], options.statusChecker)
  if (revoked) return fail(revoked.reason, revoked.details)
  return {
    ok: true,
    reason: REASON.delegationVerified,
    durationMs: elapsed(),
    details: { principal: root.onBehalfOf, chain: [describe(root)] },
    chain: [root],
    principal: root.onBehalfOf,
  }
}

export interface AuthorizeDelegatedRequestOptions extends VerifyDelegationOptions {
  /** The verifier's record of what it spent under each delegation. */
  ledger: SpendingLedger
  /** The constraint that holds budgets and amounts (default {@link BUDGET_FIELD}). */
  budgetField?: string
}

export interface DelegationAuthorization extends DelegationVerification {
  /**
   * The amount set aside under the chain's budgets: confirm it with
   * `ledger.confirm` when the action succeeds, release it with
   * `ledger.release` when it fails.
   */
  reservation?: SpendingReservation
}

/**
 * Verifies a request made under a delegation chain
 * ({@link verifyDelegationChain}), then reserves its amount (the request's
 * `maxAmount`) under the budget of every link that has one: the request is
 * refused if, with what the verifier already spent or reserved under any of
 * them, it would exceed it. Requests without an amount reserve nothing.
 */
export async function authorizeDelegatedRequest(
  verifier: Actor,
  chain: unknown,
  request: DelegatedRequest,
  options: AuthorizeDelegatedRequestOptions,
): Promise<DelegationAuthorization> {
  const start = performance.now()
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100
  const verification = await verifyDelegationChain(verifier, chain, request, options)
  if (!verification.ok || !verification.chain) return { ...verification, durationMs: elapsed() }
  const field = options.budgetField ?? BUDGET_FIELD
  const budgets: BudgetLimit[] = verification.chain
    .filter((link) => link.constraints[field] !== undefined)
    .map((link) => ({ delegation: link.hash, limit: link.constraints[field] as Money }))
  const amount = (request.constraints as Record<string, unknown>)[field]
  if (budgets.length === 0 || amount === undefined) return { ...verification, durationMs: elapsed() }
  // Nothing async between the check and the reservation: this is the atomic step.
  const check = options.ledger.reserve(amount as Money, budgets)
  const budgetDetails = check.budgets.map((b) => ({
    delegation: b.delegation,
    limit: b.limit,
    spent: b.spent,
    reserved: b.reserved,
  }))
  if (!check.ok) {
    const { chain: _chain, principal: _principal, ...rest } = verification
    return {
      ...rest,
      ok: false,
      reason: check.reason,
      durationMs: elapsed(),
      details: { ...verification.details, requested: amount, budgets: budgetDetails, message: check.message },
    }
  }
  return {
    ...verification,
    durationMs: elapsed(),
    details: { ...verification.details, requested: amount, budgets: budgetDetails },
    reservation: check.reservation,
  }
}
