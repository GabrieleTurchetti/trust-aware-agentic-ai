/**
 * What the agents do, and under which constraints.
 *
 * Every agent that spends money executes one action, and publishes its
 * schema in its signed Agent Card (`params.actions`): for each constraint of
 * a delegation, the rule that narrows it along the chain and the type of its
 * value, from the fixed vocabulary of the extension (see constraints.ts in
 * the library). The three bookings share the same constraints, so that
 * Alice's single mandate, for all three, is checked by each agent against its
 * own schema. The currency agent only quotes: it executes no action and
 * accepts no delegation.
 */
import {
  type ActionSchema,
  type ActionSchemas,
  type CallerRequirements,
  type ConstraintSchema,
  JWT_CREDENTIAL_FORMAT,
  TRUST_THRESHOLD_CONSTRAINTS,
} from 'trust-aware-agentic-ai'
import { SKILL, type Skill } from './cast.js'

export const ACTION = {
  flight: 'flight.book',
  hotel: 'hotel.reserve',
  tour: 'tour.book',
} as const

export type Action = (typeof ACTION)[keyof typeof ACTION]
export const ACTIONS: readonly Action[] = Object.values(ACTION)

/** What Alice can ask for, by the name she would use, and the action that books it. */
export const SERVICE_ACTION = { flight: ACTION.flight, hotel: ACTION.hotel, tour: ACTION.tour } as const
export type Service = keyof typeof SERVICE_ACTION
export const SERVICES = Object.keys(SERVICE_ACTION) as Service[]

/**
 * The constraints of every booking: who travels, where, when, for how much,
 * and the trust thresholds of Alice's mandate. Traveller and city stay the
 * same along the chain, the dates fall within the parent's, the amounts and
 * the high-value amount only go down, the minimum scores only up.
 */
export const TRIP_CONSTRAINTS: Readonly<Record<string, ConstraintSchema>> = {
  traveller: { rule: 'equal', type: 'string' },
  city: { rule: 'equal', type: 'string' },
  dates: { rule: 'within', type: 'dateRange' },
  maxAmount: { rule: 'max', type: 'money' },
  ...TRUST_THRESHOLD_CONSTRAINTS,
}

const schema = (description: string): ActionSchema => ({ description, constraints: { ...TRIP_CONSTRAINTS } })

export const ACTION_SCHEMAS: Readonly<Record<Action, ActionSchema>> = {
  'flight.book': schema('Books a return flight for the traveller'),
  'hotel.reserve': schema('Reserves a hotel room for the traveller'),
  'tour.book': schema('Books a guided tour for the traveller'),
}

/** The action the agents of each skill execute; currency conversion has none. */
export const SKILL_ACTION: Readonly<Partial<Record<Skill, Action>>> = {
  [SKILL.flight]: ACTION.flight,
  [SKILL.hotel]: ACTION.hotel,
  [SKILL.tour]: ACTION.tour,
}

/** The schemas an agent of `skill` publishes: those of its own action. */
export function actionSchemasOf(skill: Skill): ActionSchemas {
  const action = SKILL_ACTION[skill]
  return action ? { [action]: ACTION_SCHEMAS[action] } : {}
}

/**
 * What an agent of `skill` requires from its callers: every request signed,
 * and its action only under a chain Alice → AI Assistant → agent (two
 * delegations, D0 and D1).
 */
export function callerRequirements(skill: Skill): CallerRequirements {
  const action = SKILL_ACTION[skill]
  return {
    signedRequests: true,
    delegatedActions: action ? [action] : [],
    delegationFormats: [JWT_CREDENTIAL_FORMAT],
    maxDelegationDepth: 2,
  }
}
