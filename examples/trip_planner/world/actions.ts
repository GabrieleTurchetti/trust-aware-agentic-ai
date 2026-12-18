/**
 * What the agents do, and under which constraints.
 *
 * Alice's mandate has one root delegation for each part of her trip (a
 * component): a booking (flight, hotel, tour) or a quote (the total in
 * another currency). Every agent that spends money executes one action, and
 * publishes its schema in its signed Agent Card (`params.actions`): for each
 * constraint of a delegation, the rule that narrows it along the chain and
 * the type of its value, from the fixed vocabulary of the extension (see
 * constraints.ts in the library). The three bookings share the same
 * constraints, and each agent checks the root of its own booking against its
 * own schema. The currency agent only quotes: the root of the quote has the
 * quote action alone, which no agent executes, and the agent accepts no
 * delegation.
 */
import { type ActionSchema, type ActionSchemas, type CallerRequirements, type ConstraintSchema, JWT_CREDENTIAL_FORMAT } from 'trust-aware-agentic-ai'
import { SKILL, type Skill } from './cast.js'

export const ACTION = {
  flight: 'flight.book',
  hotel: 'hotel.reserve',
  tour: 'tour.book',
} as const

export type Action = (typeof ACTION)[keyof typeof ACTION]
export const ACTIONS: readonly Action[] = Object.values(ACTION)

/** What Alice can ask to book, by the name she would use, and the action that books it. */
export const SERVICE_ACTION = { flight: ACTION.flight, hotel: ACTION.hotel, tour: ACTION.tour } as const
export type Service = keyof typeof SERVICE_ACTION
export const SERVICES = Object.keys(SERVICE_ACTION) as Service[]

/** The action of the quote-only part of a trip: the total in another currency. No agent executes it. */
export const QUOTE_ACTION = 'currency.quote'

/** The parts of a trip Alice can ask for: the three bookings, and the total in another currency. */
export type Component = Service | 'currency'
export const COMPONENTS: readonly Component[] = [...SERVICES, 'currency']

/** The actions of each part's root in Alice's mandate. */
export const COMPONENT_ACTIONS: Readonly<Record<Component, readonly string[]>> = {
  flight: [ACTION.flight],
  hotel: [ACTION.hotel],
  tour: [ACTION.tour],
  currency: [QUOTE_ACTION],
}

/** A part of the trip that books, and spends: every part but the quote. */
export function isService(component: Component): component is Service {
  return (SERVICES as Component[]).includes(component)
}

/**
 * The constraints of every booking: who travels, where, when, for how much,
 * and whether it must be refundable. Traveller and city stay the same along
 * the chain, the dates fall within the parent's, the amounts only go down,
 * and a booking Alice wants refundable (`refundable: true`) stays so.
 *
 * When Alice approves a plan, her approval of each booking (D0′) narrows the
 * root of its part to that booking alone: the price as `maxAmount`, the days
 * of the offer, and two pins the roots do not carry, the offer (`offerId`)
 * and the DID of the agent that made it (`agent`). Every link after it
 * keeps them, and the agent books nothing else.
 */
export const TRIP_CONSTRAINTS: Readonly<Record<string, ConstraintSchema>> = {
  traveller: { rule: 'equal', type: 'string' },
  city: { rule: 'equal', type: 'string' },
  dates: { rule: 'within', type: 'dateRange' },
  maxAmount: { rule: 'max', type: 'money' },
  refundable: { rule: 'equal', type: 'boolean' },
  offerId: { rule: 'equal', type: 'string' },
  agent: { rule: 'equal', type: 'string' },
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
