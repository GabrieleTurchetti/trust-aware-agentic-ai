/**
 * The cast of the trip planner: who is who, and which Hardhat development
 * account each actor's key comes from.
 *
 * Alice asks her AI Assistant for a trip to London, 12–14 December 2026:
 * flight, hotel and a walking tour, €1,000 in all. Four agents do the work;
 * three cheaper rivals are found too and must be rejected. Ten issuers form
 * the Web of Trust behind the agents' credentials, and an arbiter settles
 * disputes.
 *
 * Every key is a Hardhat development account, derived from Hardhat's public
 * mnemonic: anybody can derive them, so they must never be used outside the
 * local chain. Account #0 deploys the contracts; the actors use #1 to #20.
 */

export const SKILL = {
  flight: 'flight-booking',
  hotel: 'hotel-booking',
  tour: 'tour-booking',
  currency: 'currency-conversion',
} as const

export type Skill = (typeof SKILL)[keyof typeof SKILL]

export type PersonId = 'alice'
export type AgentId = 'flight' | 'hotel' | 'currency' | 'tours' | 'flight-b' | 'hotel-b' | 'hotel-c'
export type IssuerId =
  | 'caa'
  | 'nta'
  | 'central-bank'
  | 'hotel-registry'
  | 'city-hotels-guild'
  | 'guides-association'
  | 'tourism-board'
  | 'financial-authority'
  | 'acme'
  | 'staycheck'
export type ActorId = PersonId | 'assistant' | 'arbiter' | AgentId | IssuerId

export type Role = 'person' | 'assistant' | 'arbiter' | 'agent' | 'issuer'

export interface ActorProfile {
  id: ActorId
  name: string
  role: Role
  /** Index of the Hardhat development account that holds the actor's key. */
  account: number
}

export interface AgentProfile extends ActorProfile {
  role: 'agent'
  /** One line for the Agent Card. */
  description: string
  skill: Skill
  /** A cheaper agent that the trust layer must reject. */
  rival: boolean
}

const agent = (
  id: AgentId,
  name: string,
  account: number,
  skill: Skill,
  description: string,
  rival = false,
): AgentProfile => ({ id, name, role: 'agent', account, skill, description, rival })

export const AGENTS: Readonly<Record<AgentId, AgentProfile>> = {
  flight: agent('flight', 'Flight Booking Agent', 4, SKILL.flight, 'Books return flights to London'),
  hotel: agent('hotel', 'Hotel Reservation Agent', 5, SKILL.hotel, 'Reserves hotel rooms in London'),
  currency: agent('currency', 'Currency Conversion Agent', 6, SKILL.currency, 'Quotes currency conversions'),
  tours: agent('tours', 'Local Tours Agent', 7, SKILL.tour, 'Books walking tours of London'),
  'flight-b': agent('flight-b', 'Flight Agent B', 8, SKILL.flight, 'Cheap flights to London', true),
  'hotel-b': agent('hotel-b', 'Hotel Agent B', 9, SKILL.hotel, 'Cheap rooms in London', true),
  'hotel-c': agent('hotel-c', 'Hotel Agent C', 10, SKILL.hotel, 'Guild-certified rooms in London', true),
}

export const ISSUERS: Readonly<Record<IssuerId, ActorProfile>> = {
  caa: { id: 'caa', name: 'Civil Aviation Authority', role: 'issuer', account: 11 },
  nta: { id: 'nta', name: 'National Tourism Agency', role: 'issuer', account: 12 },
  'central-bank': { id: 'central-bank', name: 'Central Bank', role: 'issuer', account: 13 },
  'hotel-registry': { id: 'hotel-registry', name: 'Hotel Registry', role: 'issuer', account: 14 },
  'city-hotels-guild': { id: 'city-hotels-guild', name: 'City Hotels Guild', role: 'issuer', account: 15 },
  'guides-association': { id: 'guides-association', name: 'Guides Association', role: 'issuer', account: 16 },
  'tourism-board': { id: 'tourism-board', name: 'Tourism Board', role: 'issuer', account: 17 },
  'financial-authority': { id: 'financial-authority', name: 'Financial Authority', role: 'issuer', account: 18 },
  acme: { id: 'acme', name: 'Acme Certifications', role: 'issuer', account: 19 },
  staycheck: { id: 'staycheck', name: 'StayCheck', role: 'issuer', account: 20 },
}

export const ACTORS: Readonly<Record<ActorId, ActorProfile>> = {
  alice: { id: 'alice', name: 'Alice', role: 'person', account: 1 },
  assistant: { id: 'assistant', name: 'AI Assistant', role: 'assistant', account: 2 },
  arbiter: { id: 'arbiter', name: 'Arbiter', role: 'arbiter', account: 3 },
  ...AGENTS,
  ...ISSUERS,
}

export const AGENT_IDS = Object.keys(AGENTS) as AgentId[]
export const ISSUER_IDS = Object.keys(ISSUERS) as IssuerId[]
export const ACTOR_IDS = Object.keys(ACTORS) as ActorId[]

/** Ports of the agents in the demo: 9401 to 9407. */
export const DEMO_AGENT_PORTS: Readonly<Record<AgentId, number>> = {
  flight: 9401,
  hotel: 9402,
  currency: 9403,
  tours: 9404,
  'flight-b': 9405,
  'hotel-b': 9406,
  'hotel-c': 9407,
}

/** Base URL of an agent's A2A server. */
export function agentBaseUrl(port: number): string {
  return `http://localhost:${port}`
}

/** Display name of a DID of the world, or the DID itself. */
export function nameOfDid(dids: Partial<Record<ActorId, string>>, did: string | undefined): string {
  if (!did) return 'unknown'
  const id = ACTOR_IDS.find((actor) => dids[actor] === did)
  return id ? ACTORS[id].name : did
}
