/**
 * An agent's bill: what it charges for a booking, signed with the key of its
 * DID.
 *
 * At check-in the hotel bills the stay. The bill names the booking and the
 * leaf of the hotel's own signed confirmation of it, so that an arbiter can
 * set the two side by side, and it carries the hotel's skill credential, so
 * that the arbiter learns from the hotel itself, and verifies, which skill it
 * was engaged for and who certified it. The bill is a compact JWS, outside
 * the task log: it comes after the task was anchored.
 */
import {
  type Actor,
  constraintValueError,
  credentialFromJwt,
  type Money,
  signJws,
  verifyJws,
} from 'trust-aware-agentic-ai'
import type { WorldActor } from '../world/actors.js'

export interface BillClaims {
  type: 'bill'
  /** DID of the agent that bills. */
  iss: string
  bookingRef: string
  /** Leaf hash of the agent's signed confirmation of the booking. */
  confirmation: string
  amount: Money
  /** The agent's skill credential, as a compact JWT. */
  credential: string
  iat: number
}

/** Signs a bill with the agent's key. */
export async function signBill(agent: WorldActor, input: Pick<BillClaims, 'bookingRef' | 'confirmation' | 'amount' | 'credential'>): Promise<string> {
  const claims: BillClaims = { type: 'bill', iss: agent.identifier.did, ...input, iat: Math.floor(Date.now() / 1000) }
  return signJws(agent.actor, agent.identifier, JSON.stringify(claims), { header: { typ: 'JWT' } })
}

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/**
 * Verifies a bill: signed by `signer` with a key its DID document lists now,
 * and well formed. The credential it carries is not verified here.
 */
export async function verifyBill(verifier: Actor, jws: unknown, options: { signer: string }): Promise<{ ok: true; claims: BillClaims } | { ok: false; reason: string }> {
  if (typeof jws !== 'string') return { ok: false, reason: 'no bill' }
  const signature = await verifyJws(verifier, jws, { signer: options.signer })
  if (!signature.ok || !signature.payload) return { ok: false, reason: `the bill's signature: ${signature.reason}` }
  let claims: Partial<BillClaims>
  try {
    claims = JSON.parse(signature.payload.toString('utf8')) as Partial<BillClaims>
  } catch {
    return { ok: false, reason: 'the bill is not JSON' }
  }
  if (claims.type !== 'bill' || claims.iss !== options.signer) return { ok: false, reason: 'not a bill of the signer' }
  if (!isString(claims.bookingRef) || !isString(claims.confirmation) || !isString(claims.credential) || typeof claims.iat !== 'number') {
    return { ok: false, reason: 'the bill lacks a booking, a confirmation, a credential or a date' }
  }
  const amountError = constraintValueError('money', claims.amount)
  if (amountError) return { ok: false, reason: `the amount of the bill: ${amountError}` }
  try {
    credentialFromJwt(claims.credential)
  } catch {
    return { ok: false, reason: 'the credential of the bill is not a JWT credential' }
  }
  return { ok: true, claims: claims as BillClaims }
}
