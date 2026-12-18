/**
 * The AI Assistant's reading of Alice's approval of its plan (D0′).
 *
 * For each booking of the plan, Alice's wallet signed an approval: a root of
 * its own that narrows the root of the booking's part to that booking. The
 * assistant verifies each one (her signature with her current key,
 * addressed to it, valid, not revoked) and checks that it is the approval it
 * asked for: signed by the principal of the mandate, with the status entry
 * of the mandate (revoking the mandate revokes it); its terms name the
 * root of the part (`narrows`), the mandate, the part, whether the trip
 * needs it, and the arbiters of the root; its actions are the root's; its
 * constraints are the root's narrowed to the booking (the price as
 * `maxAmount`, the offer's days, the offer and the agent); and it narrows
 * the root under the schema the agent publishes in its signed Agent Card.
 * Nothing else is accepted. The booking then goes ahead under the approval,
 * once.
 */
import { isDeepStrictEqual } from 'node:util'
import { type ActionSchemas, type Delegation, delegationNarrowingErrors, type StatusChecker, verifyMandate } from 'trust-aware-agentic-ai'
import { type ApprovalTerms, approvalConstraints, type PlanRequest, type SignedApproval } from '../wallet/approval.js'
import type { WorldActor } from '../world/actors.js'
import { SERVICE_ACTION, type Service } from '../world/actions.js'
import type { MandateInfo } from './mandate.js'

/** An approval the assistant verified. */
export interface VerifiedApproval {
  component: Service
  delegation: Delegation
  /** The hash of the root it narrows. */
  narrows: string
}

export type ApprovalVerification = { ok: true; approvals: VerifiedApproval[] } | { ok: false; reason: string }

/** Verifies Alice's approvals of a plan against the plan the assistant asked her to approve, and its mandate. */
export async function verifyApprovals(
  assistant: WorldActor,
  approvals: readonly Pick<SignedApproval, 'component' | 'jwt'>[],
  plan: PlanRequest,
  mandate: MandateInfo,
  options: { statusChecker: StatusChecker; schemasOf: (component: Service) => ActionSchemas },
): Promise<ApprovalVerification> {
  const fail = (reason: string): ApprovalVerification => ({ ok: false, reason })
  const asked = plan.bookings.map((b) => b.component)
  const given = approvals.map((a) => a.component)
  if (!isDeepStrictEqual(given, asked)) return fail(`the approvals are for ${given.join(', ') || 'nothing'}, not for ${asked.join(', ')}`)
  const verified: VerifiedApproval[] = []
  for (const [i, booking] of plan.bookings.entries()) {
    const where = `the approval of the ${booking.component}`
    const part = mandate.parts.find((p) => p.component === booking.component)
    const root = part?.delegation
    if (!part || !root || root.hash !== booking.root) return fail(`${where}: the plan does not name the root of the ${booking.component}`)
    const result = await verifyMandate(assistant.actor, approvals[i]!.jwt, { delegate: assistant.identifier.did, statusChecker: options.statusChecker })
    const approval = result.chain?.[0]
    if (!result.ok || !approval) return fail(`${where}: ${result.reason}`)
    if (approval.issuer !== root.issuer) return fail(`${where}: signed by another principal`)
    if (!isDeepStrictEqual(approval.credential.credentialStatus, root.credential.credentialStatus)) {
      return fail(`${where}: its status entry is not the mandate's, so revoking the mandate would not revoke it`)
    }
    const terms: ApprovalTerms = { narrows: root.hash, mandateId: mandate.id ?? '', component: booking.component, required: part.required, arbiters: part.arbiters }
    if (!isDeepStrictEqual(approval.terms, terms)) return fail(`${where}: its terms (the root it narrows, the mandate, the part, the arbiters) are not those of the plan`)
    if (!isDeepStrictEqual(approval.actions, root.actions)) return fail(`${where}: actions ${approval.actions.join(', ')}, not those of the root`)
    if (!isDeepStrictEqual(approval.constraints, approvalConstraints(root.constraints, booking))) return fail(`${where}: its constraints are not the booking of the plan`)
    const action = SERVICE_ACTION[booking.component]
    const errors = delegationNarrowingErrors(options.schemasOf(booking.component), action, root, approval)
    if (errors.length > 0) return fail(`${where}: it does not narrow the root of the ${booking.component}: ${errors.join('; ')}`)
    verified.push({ component: booking.component, delegation: approval, narrows: root.hash })
  }
  return { ok: true, approvals: verified }
}
