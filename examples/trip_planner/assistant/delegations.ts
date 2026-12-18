/**
 * The AI Assistant's delegations to the agents it chose (D1).
 *
 * Each booking goes ahead under the root of its own part in Alice's
 * mandate. The D1 to the agent narrows that root, and only that root, under
 * the schema the agent publishes in its signed Agent Card, and keeps all its
 * constraints: the traveller, the city, the days, the cap (the budget of the
 * booking) and, where Alice wants a refundable booking, `refundable: true`.
 * Before signing, the code checks the narrowing and that the arbiter is one
 * the root lists. Each D1 is then signed by the assistant, bound to the
 * task, valid for one hour (never beyond the root) and revocable through the
 * assistant's status list; its terms name the arbiter of disputes about the
 * booking: the first arbiter of the root that the agent accepts.
 */
import path from 'node:path'
import {
  type ActionSchemas,
  BUDGET_FIELD,
  type ConstraintSet,
  constraintValueError,
  credentialJwt,
  type Delegation,
  delegationNarrowingErrors,
  issueDelegation,
  jwtHash,
  mandateArbitersOf,
  type Money,
  StatusListIssuer,
} from 'trust-aware-agentic-ai'
import type { WorldActor } from '../world/actors.js'
import type { Action } from '../world/actions.js'
import type { Deployment } from '../world/deployment.js'

/** How long a D1 is valid. */
export const D1_VALIDITY_MS = 60 * 60 * 1000

/** An agent the assistant delegates to. */
export interface DelegationTarget {
  did: string
  /** Its name, for the narrative. */
  name: string
  action: Action
  /** The schemas the agent publishes in its verified Agent Card. */
  schemas: ActionSchemas
  /** DID of the arbiter of disputes: listed in the root's terms, accepted by the agent, named in the D1's terms. */
  arbiter: string
}

export interface PlannedDelegation {
  /** The root of the part, which the D1 narrows. */
  root: Delegation
  target: DelegationTarget
  /** The root's constraints. */
  constraints: ConstraintSet
  /** The cap of the booking. */
  budget: Money
  expiresAt: number
}

export type DelegationPlan = { ok: true; delegation: PlannedDelegation } | { ok: false; errors: string[] }

/**
 * Plans the D1 of one booking: the root's constraints, for the target's
 * action only. The plan is refused, with every reason, when the root has no
 * budget, when the D1 would not narrow the root under the target's schema,
 * or when the root does not list the arbiter.
 */
export function planDelegation(root: Delegation, target: DelegationTarget, options: { now?: number } = {}): DelegationPlan {
  const limitError = constraintValueError('money', root.constraints[BUDGET_FIELD])
  if (limitError) return { ok: false, errors: [`the root has no budget: ${limitError}`] }
  const budget = { ...(root.constraints[BUDGET_FIELD] as Money) }
  const constraints = structuredClone(root.constraints as ConstraintSet)
  const expiresAt = Math.min((options.now ?? Date.now()) + D1_VALIDITY_MS, root.expiresAt)
  const errors = delegationNarrowingErrors(target.schemas, target.action, root, { actions: [target.action], constraints, expiresAt }).map(
    (problem) => `${target.name}, ${target.action}: ${problem}`,
  )
  if (!(mandateArbitersOf(root.terms) ?? []).some((a) => a.did === target.arbiter)) errors.push(`${target.name}: the root does not list the arbiter ${target.arbiter}`)
  return errors.length > 0 ? { ok: false, errors } : { ok: true, delegation: { root, target, constraints, budget, expiresAt } }
}

/** A D1 the assistant signed. */
export interface IssuedDelegation {
  /** The root it narrows. */
  root: Delegation
  target: DelegationTarget
  jwt: string
  hash: string
  budget: Money
  statusIndex: number
  expiresAt: string
}

/** The assistant's status list, which keeps its next index in the data folder. */
export function assistantStatusList(assistant: WorldActor, deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>): StatusListIssuer {
  return new StatusListIssuer(
    assistant.actor,
    assistant.identifier,
    { chainId: deployment.network.chainId, address: deployment.contracts.statusList },
    { stateFile: path.join(deployment.dataDir, 'assistant.status-list.json') },
  )
}

/** Signs the planned D1s, each under its own root, bound to `taskId`, each with an entry of the assistant's status list. */
export async function issueTaskDelegations(
  assistant: WorldActor,
  deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>,
  plan: PlannedDelegation[],
  taskId: string,
  options: { now?: Date } = {},
): Promise<IssuedDelegation[]> {
  const statusList = assistantStatusList(assistant, deployment)
  const issued: IssuedDelegation[] = []
  for (const planned of plan) {
    const statusIndex = statusList.allocateIndex()
    const credential = await issueDelegation(assistant.actor, {
      issuer: assistant.identifier.did,
      subject: planned.target.did,
      onBehalfOf: planned.root.onBehalfOf,
      actions: [planned.target.action],
      constraints: planned.constraints,
      parent: planned.root.jwt,
      taskId,
      terms: { arbiter: planned.target.arbiter },
      ...(options.now ? { issuanceDate: options.now } : {}),
      expirationDate: new Date(planned.expiresAt),
      credentialStatus: statusList.entry(statusIndex),
    })
    const jwt = credentialJwt(credential)
    issued.push({
      root: planned.root,
      target: planned.target,
      jwt,
      hash: jwtHash(jwt),
      budget: planned.budget,
      statusIndex,
      expiresAt: new Date(planned.expiresAt).toISOString(),
    })
  }
  return issued
}
