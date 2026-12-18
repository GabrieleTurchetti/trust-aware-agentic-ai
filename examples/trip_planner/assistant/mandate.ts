/**
 * The AI Assistant's reading of Alice's mandate.
 *
 * It verifies every root Alice signed (her signature with her current key,
 * addressed to the assistant, valid, not revoked) and checks that together
 * they are the mandate it asked for: one root for each part it asked for,
 * sharing one id, each with the actions of its part, the constraints its
 * facts give, and the terms the wallet computes from them. It recomputes
 * every level with the rule of the library: a level comes from the facts, or
 * from Alice's override, which must start from the computed level, and
 * which, for a lowering, must carry the warning she confirmed. Nothing else
 * is accepted. Each booking then goes ahead under the root of its own part,
 * the only root its agent is shown.
 */
import { isDeepStrictEqual } from 'node:util'
import {
  BARS,
  type BookingRisk,
  type ConstraintSet,
  type DateRange,
  type Delegation,
  type LevelOverride,
  type MandateArbiter,
  mandateArbitersOf,
  type StatusChecker,
  verifyMandate,
} from 'trust-aware-agentic-ai'
import { type MandateRequest, plannedRoots, type PlannedRoot, type RootTerms, type SignedMandate } from '../wallet/mandate.js'
import type { WorldActor } from '../world/actors.js'
import { type Component, isService, type Service } from '../world/actions.js'

/** One part of Alice's mandate, as the assistant holds it. */
export interface MandatePart {
  component: Component
  /** The trip needs it. */
  required: boolean
  /** The verified root, with the trust layer; absent in the baseline. */
  delegation?: Delegation
  actions: string[]
  constraints: ConstraintSet
  /** Bookings: the facts Alice confirmed, the points and the levels. */
  risk?: BookingRisk
  /** The lowest agent score accepted for the part. */
  bar: number
  /** Bookings: the arbiters of disputes, in Alice's order. */
  arbiters: MandateArbiter[]
}

/** Alice's mandate: the verified roots with the trust layer, its unsigned facts in the baseline. */
export interface MandateInfo {
  /** The id the roots share; absent in the baseline. */
  id?: string
  traveller: string
  city: string
  dates: DateRange
  parts: MandatePart[]
  expiresAt: number
}

const DAY_MS = 24 * 3600 * 1000

function partOf(root: PlannedRoot, delegation?: Delegation): MandatePart {
  const terms = (delegation?.terms ?? root.terms) as unknown as RootTerms
  return {
    component: root.component,
    required: terms.required,
    ...(delegation ? { delegation } : {}),
    actions: delegation ? [...delegation.actions] : [...root.actions],
    constraints: structuredClone(delegation ? (delegation.constraints as ConstraintSet) : root.constraints),
    ...(terms.risk ? { risk: terms.risk } : {}),
    bar: terms.risk ? BARS[terms.risk.level] : BARS.quote,
    arbiters: (delegation ? mandateArbitersOf(delegation.terms) : terms.arbiters) ?? [],
  }
}

/** The mandate as the baseline holds it: the facts of the request, unsigned, with the levels of the same rule. */
export function unsignedMandate(request: MandateRequest, now: number = Date.now()): MandateInfo {
  return {
    traveller: request.traveller,
    city: request.city,
    dates: { ...request.dates },
    parts: plannedRoots(request, 'unsigned').map((root) => partOf(root)),
    expiresAt: now + request.validityDays * DAY_MS,
  }
}

export type MandateVerification = { ok: true; mandate: MandateInfo } | { ok: false; reason: string }

/**
 * Verifies the roots of a signed mandate against the request the assistant
 * made, and returns the mandate it may act on.
 */
export async function verifySignedMandate(
  assistant: WorldActor,
  signed: Pick<SignedMandate, 'mandateId' | 'roots'>,
  request: MandateRequest,
  options: { statusChecker: StatusChecker },
): Promise<MandateVerification> {
  const fail = (reason: string): MandateVerification => ({ ok: false, reason })
  const asked = request.components.map((c) => c.component)
  const given = signed.roots.map((r) => r.component)
  if (!isDeepStrictEqual(given, asked)) return fail(`the roots are for ${given.join(', ') || 'nothing'}, not for ${asked.join(', ')}`)
  const delegations: Delegation[] = []
  for (const root of signed.roots) {
    const verified = await verifyMandate(assistant.actor, root.jwt, { delegate: assistant.identifier.did, statusChecker: options.statusChecker })
    if (!verified.ok || !verified.chain?.[0]) return fail(`the root of the ${root.component}: ${verified.reason}`)
    delegations.push(verified.chain[0])
  }
  // Alice's overrides, the only change she may make: the wallet's own computation must give back every root.
  const overrides: Partial<Record<Service, LevelOverride>> = {}
  for (const [i, delegation] of delegations.entries()) {
    const component = asked[i]!
    const override = (delegation.terms as { risk?: { override?: LevelOverride } } | undefined)?.risk?.override
    if (override !== undefined && isService(component)) overrides[component] = override
  }
  let expected: PlannedRoot[]
  try {
    expected = plannedRoots(request, signed.mandateId, overrides)
  } catch (e) {
    return fail(`an override is not one Alice may make: ${e instanceof Error ? e.message : String(e)}`)
  }
  for (const [i, delegation] of delegations.entries()) {
    const root = expected[i]!
    const where = `the root of the ${root.component}`
    if (delegation.issuer !== delegations[0]!.issuer) return fail(`${where}: signed by another principal`)
    if (!isDeepStrictEqual(delegation.actions, root.actions)) return fail(`${where}: actions ${delegation.actions.join(', ')}, not ${root.actions.join(', ')}`)
    if (!isDeepStrictEqual(delegation.constraints, root.constraints)) return fail(`${where}: its constraints are not those of the request`)
    if (!isDeepStrictEqual(delegation.terms, root.terms)) return fail(`${where}: its terms (id, part, arbiters, risk, bar) are not those the rule gives the request`)
  }
  return {
    ok: true,
    mandate: {
      id: signed.mandateId,
      traveller: request.traveller,
      city: request.city,
      dates: { ...request.dates },
      parts: expected.map((root, i) => partOf(root, delegations[i])),
      expiresAt: Math.min(...delegations.map((d) => d.expiresAt)),
    },
  }
}
