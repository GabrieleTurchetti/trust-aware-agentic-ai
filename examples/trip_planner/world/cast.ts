/**
 * The cast of the trip planner: who is who, and which Hardhat development
 * account each actor's key comes from.
 *
 * Alice asks her AI Assistant for a trip to London, 12–14 December 2026: a
 * refundable flight up to €350, a hotel up to €450 that need not be
 * refundable, a refundable walking tour up to €80, and the total in pounds.
 * Four agents do the work; three cheaper rivals are found too. Two are
 * rejected; the third, Hotel Agent C, may quote, but its score is below the
 * bar of the hotel, so it cannot be booked. Hotel Agent D, certified by the
 * same Hotel Registry as the Hotel Reservation Agent, asks more for its room:
 * it is booked only when the Hotel Reservation Agent is out, after a ruling
 * against it. Ten issuers form the Web of Trust behind the agents'
 * credentials. The Consumer Arbitration Board settles
 * disputes, with an arbitration credential from an eleventh issuer, the
 * Consumer Protection Authority.
 *
 * Every key is a Hardhat development account, derived from Hardhat's public
 * mnemonic: anybody can derive them, so they must never be used outside the
 * local chain. Account #0 deploys the contracts; the actors use #1 to #22.
 */

export const SKILL = {
  flight: 'flight-booking',
  hotel: 'hotel-booking',
  tour: 'tour-booking',
  currency: 'currency-conversion',
  /** The skill of arbiters (ARBITRATION_SKILL in the library). */
  arbitration: 'arbitration',
} as const

export type Skill = (typeof SKILL)[keyof typeof SKILL]
/** The skills of the agents: every skill but arbitration. */
export type AgentSkill = Exclude<Skill, typeof SKILL.arbitration>

export type PersonId = 'alice'
export type AgentId = 'flight' | 'hotel' | 'currency' | 'tours' | 'flight-b' | 'hotel-b' | 'hotel-c' | 'hotel-d'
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
  | 'cpa'
/** The arbiters of the world: one, the Consumer Arbitration Board. */
export type ArbiterId = 'arbiter'
export type ActorId = PersonId | 'assistant' | ArbiterId | AgentId | IssuerId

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
  skill: AgentSkill
  /** A cheaper agent that the trust layer must keep from booking. */
  rival: boolean
  /** The arbiters it accepts for disputes about its bookings, published in its Agent Card. */
  acceptedArbiters: readonly ArbiterId[]
}

const agent = (
  id: AgentId,
  name: string,
  account: number,
  skill: AgentSkill,
  description: string,
  rival = false,
): AgentProfile => ({ id, name, role: 'agent', account, skill, description, rival, acceptedArbiters: ['arbiter'] })

export const AGENTS: Readonly<Record<AgentId, AgentProfile>> = {
  flight: agent('flight', 'Flight Booking Agent', 4, SKILL.flight, 'Books return flights to London'),
  hotel: agent('hotel', 'Hotel Reservation Agent', 5, SKILL.hotel, 'Reserves hotel rooms in London'),
  currency: agent('currency', 'Currency Conversion Agent', 6, SKILL.currency, 'Quotes currency conversions'),
  tours: agent('tours', 'Local Tours Agent', 7, SKILL.tour, 'Books walking tours of London'),
  'flight-b': agent('flight-b', 'Flight Agent B', 8, SKILL.flight, 'Cheap flights to London', true),
  'hotel-b': agent('hotel-b', 'Hotel Agent B', 9, SKILL.hotel, 'Cheap rooms in London', true),
  'hotel-c': agent('hotel-c', 'Hotel Agent C', 10, SKILL.hotel, 'Guild-certified rooms in London', true),
  'hotel-d': agent('hotel-d', 'Hotel Agent D', 22, SKILL.hotel, 'Reserves rooms in Covent Garden, London'),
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
  cpa: { id: 'cpa', name: 'Consumer Protection Authority', role: 'issuer', account: 21 },
}

export const ACTORS: Readonly<Record<ActorId, ActorProfile>> = {
  alice: { id: 'alice', name: 'Alice', role: 'person', account: 1 },
  assistant: { id: 'assistant', name: 'AI Assistant', role: 'assistant', account: 2 },
  arbiter: { id: 'arbiter', name: 'Consumer Arbitration Board', role: 'arbiter', account: 3 },
  ...AGENTS,
  ...ISSUERS,
}

/**
 * What the AI Assistant knows about Alice without asking her: her name (the
 * traveller of every booking), the currency she pays in, and her home city.
 */
export const ALICE_PROFILE = { name: 'Alice', currency: 'EUR', home: 'Rome' } as const

/** Alice's request, as she types it. */
export const ALICE_REQUEST =
  'London, 12–14 December 2026: a refundable flight up to €350, a hotel up to €450 (non-refundable is fine) and a refundable walking tour up to €80; tell me the total in pounds.'

/** The day Alice asks: the scenario's "today", against which dates without a year are read. */
export const REQUEST_DATE = '2026-12-01'

export const AGENT_IDS = Object.keys(AGENTS) as AgentId[]
export const ISSUER_IDS = Object.keys(ISSUERS) as IssuerId[]
export const ACTOR_IDS = Object.keys(ACTORS) as ActorId[]

/**
 * The AI Assistant's trust anchors: the issuers it trusts directly, each for
 * some skills. An anchor scores 1 within its skills. The Consumer Protection
 * Authority is an anchor for arbitration only: the assistant's trust in an
 * arbiter is its score, for arbitration, of the arbiter's credential issuer.
 */
export const ASSISTANT_ANCHORS: Readonly<Partial<Record<IssuerId, readonly Skill[]>>> = {
  caa: [SKILL.flight],
  nta: [SKILL.hotel, SKILL.tour],
  'central-bank': [SKILL.currency],
  cpa: [SKILL.arbitration],
}

/** An `EndorsementCredential`: the endorser vouches for the endorsed issuer, for some skills. */
export interface EndorsementSpec {
  endorser: IssuerId
  endorsed: IssuerId
  scope: readonly Skill[]
  weight: number
}

/** The endorsements of the Web of Trust. Acme Certifications and StayCheck vouch for each other: a Sybil ring. */
export const ENDORSEMENTS: readonly EndorsementSpec[] = [
  { endorser: 'nta', endorsed: 'hotel-registry', scope: [SKILL.hotel], weight: 0.9 },
  { endorser: 'hotel-registry', endorsed: 'city-hotels-guild', scope: [SKILL.hotel], weight: 0.7 },
  { endorser: 'nta', endorsed: 'guides-association', scope: [SKILL.tour], weight: 0.9 },
  { endorser: 'guides-association', endorsed: 'tourism-board', scope: [SKILL.tour], weight: 0.8 },
  { endorser: 'nta', endorsed: 'tourism-board', scope: [SKILL.tour], weight: 0.6 },
  { endorser: 'central-bank', endorsed: 'financial-authority', scope: [SKILL.currency], weight: 0.95 },
  { endorser: 'acme', endorsed: 'staycheck', scope: [SKILL.hotel], weight: 1 },
  { endorser: 'staycheck', endorsed: 'acme', scope: [SKILL.hotel], weight: 1 },
]

/** Who issues each agent's skill credential; the Civil Aviation Authority revokes Flight Agent B's. The Hotel Registry certifies two hotels. */
export const SKILL_CREDENTIALS: Readonly<Record<AgentId, { issuer: IssuerId; revoked?: boolean }>> = {
  flight: { issuer: 'caa' },
  hotel: { issuer: 'hotel-registry' },
  currency: { issuer: 'financial-authority' },
  tours: { issuer: 'tourism-board' },
  'flight-b': { issuer: 'caa', revoked: true },
  'hotel-b': { issuer: 'acme' },
  'hotel-c': { issuer: 'city-hotels-guild' },
  'hotel-d': { issuer: 'hotel-registry' },
}

/**
 * The Consumer Arbitration Board's skill credential, from the Consumer
 * Protection Authority: it lists it at the `CredentialList` service of its DID
 * document, where any verifier finds it from the Board's address in a ruling
 * record. The assistant trusts the Board t = 1 (an anchor's credential).
 */
export const ARBITER_CREDENTIAL = { holder: 'arbiter', issuer: 'cpa', skill: SKILL.arbitration } as const

/**
 * The arbiters the AI Assistant proposes for Alice's mandates, in order of
 * preference: its configuration. Alice reads them in one sentence of her
 * mandate and signs them with the rest; each agent is then engaged under the
 * first of them that it accepts.
 */
export const ASSISTANT_ARBITERS: readonly ArbiterId[] = ['arbiter']

/** The score of every issuer for its skill, as the AI Assistant sees it. */
export const EXPECTED_ISSUER_SCORES: Readonly<Record<IssuerId, { skill: Skill; score: number }>> = {
  caa: { skill: SKILL.flight, score: 1 },
  nta: { skill: SKILL.hotel, score: 1 },
  'central-bank': { skill: SKILL.currency, score: 1 },
  'hotel-registry': { skill: SKILL.hotel, score: 0.9 },
  'guides-association': { skill: SKILL.tour, score: 0.9 },
  'financial-authority': { skill: SKILL.currency, score: 0.95 },
  'tourism-board': { skill: SKILL.tour, score: 0.888 },
  'city-hotels-guild': { skill: SKILL.hotel, score: 0.63 },
  acme: { skill: SKILL.hotel, score: 0 },
  staycheck: { skill: SKILL.hotel, score: 0 },
  cpa: { skill: SKILL.arbitration, score: 1 },
}

/** What the AI Assistant must decide about each agent, and why. */
export const EXPECTED_DECISIONS: Readonly<Record<AgentId, { accepted: boolean; reason: string; score?: number }>> = {
  flight: { accepted: true, reason: 'accepted', score: 1 },
  hotel: { accepted: true, reason: 'accepted', score: 0.9 },
  currency: { accepted: true, reason: 'accepted', score: 0.95 },
  tours: { accepted: true, reason: 'accepted', score: 0.888 },
  'flight-b': { accepted: false, reason: 'revoked credential' },
  'hotel-b': { accepted: false, reason: 'no trust path', score: 0 },
  'hotel-c': { accepted: false, reason: 'trust score below threshold', score: 0.63 },
  'hotel-d': { accepted: true, reason: 'accepted', score: 0.9 },
}

/** Ports of the agents in the demo: 9401 to 9408. */
export const DEMO_AGENT_PORTS: Readonly<Record<AgentId, number>> = {
  flight: 9401,
  hotel: 9402,
  currency: 9403,
  tours: 9404,
  'flight-b': 9405,
  'hotel-b': 9406,
  'hotel-c': 9407,
  'hotel-d': 9408,
}

/** Port of the issuers' web, which hosts their lists of endorsements, in the demo. */
export const DEMO_ISSUERS_WEB_PORT = 9409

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
