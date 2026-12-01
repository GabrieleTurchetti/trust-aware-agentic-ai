/**
 * The AI Assistant's delegations to the agents it chose (D1).
 *
 * Alice's budget is split by fixed shares: 35 % for the flight, 45 % for the
 * hotel, 8 % for the tour (€350, €450 and €80 of her €1,000). Before signing
 * anything, the code checks that each D1 narrows Alice's mandate under the
 * schema the agent publishes in its signed Agent Card, and that the budgets
 * add up to at most the mandate's maximum (880 ≤ 1,000). Each D1 is then
 * signed by the assistant, bound to the task, valid for one hour (never
 * beyond the mandate) and revocable through the assistant's status list.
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
  type Money,
  siblingBudgetErrors,
  StatusListIssuer,
} from 'trust-aware-agentic-ai'
import type { WorldActor } from '../world/actors.js'
import type { Action } from '../world/actions.js'
import type { Deployment } from '../world/deployment.js'

/** The share of Alice's budget each booking may spend. */
export const BUDGET_SHARES: Readonly<Record<Action, number>> = {
  'flight.book': 0.35,
  'hotel.reserve': 0.45,
  'tour.book': 0.08,
}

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
}

export interface PlannedDelegation {
  target: DelegationTarget
  /** D0's constraints, with the agent's share of the budget. */
  constraints: ConstraintSet
  budget: Money
  expiresAt: number
}

export type DelegationPlan =
  | { ok: true; delegations: PlannedDelegation[]; total: Money; limit: Money }
  | { ok: false; errors: string[] }

export interface PlanOptions {
  /** Shares of the budget, by action (default {@link BUDGET_SHARES}). */
  shares?: Partial<Record<Action, number>>
  now?: number
}

const toCents = (amount: number) => Math.round(amount * 100) / 100

/**
 * Plans one D1 per target: D0's constraints with the target's share of the
 * budget, for its action only. The plan is refused, with every reason, when a
 * D1 would not narrow D0 under the target's schema or when the budgets add up
 * to more than D0's maximum.
 */
export function planDelegations(mandate: Delegation, targets: DelegationTarget[], options: PlanOptions = {}): DelegationPlan {
  const shares = { ...BUDGET_SHARES, ...options.shares }
  const limitError = constraintValueError('money', mandate.constraints[BUDGET_FIELD])
  if (limitError) return { ok: false, errors: [`the mandate has no budget: ${limitError}`] }
  const limit = mandate.constraints[BUDGET_FIELD] as Money
  const expiresAt = Math.min((options.now ?? Date.now()) + D1_VALIDITY_MS, mandate.expiresAt)
  const errors: string[] = []
  const delegations = targets.map((target): PlannedDelegation => {
    const share = shares[target.action] ?? 0
    const budget = { amount: toCents(limit.amount * share), currency: limit.currency }
    const constraints = { ...(mandate.constraints as ConstraintSet), [BUDGET_FIELD]: budget }
    const problems = delegationNarrowingErrors(target.schemas, target.action, mandate, { actions: [target.action], constraints, expiresAt })
    errors.push(...problems.map((problem) => `${target.name}, ${target.action}: ${problem}`))
    return { target, constraints, budget, expiresAt }
  })
  errors.push(...siblingBudgetErrors(mandate.constraints, delegations.map((d) => d.constraints)))
  if (errors.length > 0) return { ok: false, errors }
  const total = { amount: toCents(delegations.reduce((sum, d) => sum + d.budget.amount, 0)), currency: limit.currency }
  return { ok: true, delegations, total, limit }
}

/** A D1 the assistant signed. */
export interface IssuedDelegation {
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

/** Signs the planned D1s, bound to `taskId`, each with an entry of the assistant's status list. */
export async function issueTaskDelegations(
  assistant: WorldActor,
  deployment: Pick<Deployment, 'network' | 'contracts' | 'dataDir'>,
  mandate: Delegation,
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
      onBehalfOf: mandate.onBehalfOf,
      actions: [planned.target.action],
      constraints: planned.constraints,
      parent: mandate.jwt,
      taskId,
      ...(options.now ? { issuanceDate: options.now } : {}),
      expirationDate: new Date(planned.expiresAt),
      credentialStatus: statusList.entry(statusIndex),
    })
    const jwt = credentialJwt(credential)
    issued.push({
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
