/**
 * The cast of the business trip scenario (README, "Cast"), milestone 1:
 * without the Web of Trust, every verifier accepts credentials only from a
 * fixed list of trusted issuers.
 */
import type { Outcome } from 'trust-aware-agentic-ai'

export const SKILL = {
  travel: 'travel-booking',
  flight: 'flight-booking',
  hotel: 'hotel-booking',
} as const

/** How each skill appears in the Agent Cards. */
export const SKILL_CARDS: Record<string, { name: string; description: string; tags: string[] }> = {
  [SKILL.travel]: { name: 'Trip booking', description: 'Books flights and hotels for a trip, within a budget', tags: ['travel'] },
  [SKILL.flight]: { name: 'Flight booking', description: 'Finds return or one-way flights between Italian cities', tags: ['flight', 'italy'] },
  [SKILL.hotel]: { name: 'Hotel room booking', description: 'Books rooms for given dates and guests', tags: ['hotel', 'milan'] },
}

export type IssuerId = 'travel-licensing' | 'caa' | 'hotel-registry' | 'acme-cert'

export interface IssuerProfile {
  id: IssuerId
  name: string
}

export const ISSUERS: Record<IssuerId, IssuerProfile> = {
  'travel-licensing': { id: 'travel-licensing', name: 'Travel Agency Licensing Body' },
  caa: { id: 'caa', name: 'Civil Aviation Authority' },
  'hotel-registry': { id: 'hotel-registry', name: 'Regional Hotel Registry' },
  'acme-cert': { id: 'acme-cert', name: 'Acme Certifications' },
}

/** The agents that serve A2A requests. */
export type ServerAgentId = 'booking' | 'ita' | 'airline-b' | 'grandhotel' | 'hotel-b'
export type ProviderId = Exclude<ServerAgentId, 'booking'>
export type AgentId = 'assistant' | ServerAgentId

export interface AgentProfile {
  id: AgentId
  name: string
  /** One line for the Agent Card. */
  description: string
  /** The skill of its credential and Agent Card; the Assistant has none. */
  skill?: string
  /** Issuer of its skill credential. */
  issuer?: IssuerId
  licence?: string
  /** The CAA revokes its credential during setup. */
  revoked?: boolean
  /** Issuers it accepts when it verifies other agents. */
  trustedIssuers: IssuerId[]
}

export const AGENTS: Record<AgentId, AgentProfile> = {
  assistant: {
    id: 'assistant',
    name: 'Assistant',
    description: "Alice's personal assistant",
    trustedIssuers: ['travel-licensing'],
  },
  booking: {
    id: 'booking',
    name: 'Booking agent',
    description: 'Books trips: finds airline and hotel agents and delegates to them',
    skill: SKILL.travel,
    issuer: 'travel-licensing',
    licence: 'Licensed travel agency, Rome',
    trustedIssuers: ['caa', 'hotel-registry'],
  },
  ita: {
    id: 'ita',
    name: 'ITA Airways agent',
    description: 'Flight offers of ITA Airways',
    skill: SKILL.flight,
    issuer: 'caa',
    licence: 'Air Operator Certificate IT-001',
    trustedIssuers: ['caa', 'travel-licensing'],
  },
  'airline-b': {
    id: 'airline-b',
    name: 'Airline B agent',
    description: 'Flight offers of Airline B',
    skill: SKILL.flight,
    issuer: 'caa',
    licence: 'Air Operator Certificate IT-002',
    revoked: true,
    trustedIssuers: [],
  },
  grandhotel: {
    id: 'grandhotel',
    name: 'Grand Hotel agent',
    description: 'Checks availability and books rooms at Grand Hotel, Milan',
    skill: SKILL.hotel,
    issuer: 'hotel-registry',
    licence: 'Licensed accommodation, Milan',
    trustedIssuers: ['travel-licensing'],
  },
  'hotel-b': {
    id: 'hotel-b',
    name: 'Hotel B agent',
    description: 'Checks availability and books rooms at Hotel B, Milan',
    skill: SKILL.hotel,
    issuer: 'acme-cert',
    licence: 'Certified accommodation, Milan',
    trustedIssuers: [],
  },
}

export const PROVIDERS: readonly ProviderId[] = ['ita', 'airline-b', 'grandhotel', 'hotel-b']
export const SERVER_AGENTS: readonly ServerAgentId[] = ['booking', ...PROVIDERS]

/** TCP ports of a run: the chain and one per server agent. */
export type Ports = { chain: number } & Record<ServerAgentId, number>

/**
 * Ports of the demo. The tests use others, and the other examples and the
 * library tests use 8545 to 8555, 9001, 9002 and 9101 to 9112.
 */
export const DEMO_PORTS: Ports = {
  chain: 8560,
  booking: 9201,
  ita: 9202,
  'airline-b': 9203,
  grandhotel: 9204,
  'hotel-b': 9205,
}

/** What the trust policies must decide about each candidate (README, phases 1 and 3, without the Web of Trust). */
export const EXPECTED: Record<ServerAgentId, { outcome: Outcome; reason: string }> = {
  booking: { outcome: 'accepted', reason: 'accepted' },
  ita: { outcome: 'accepted', reason: 'accepted' },
  'airline-b': { outcome: 'rejected', reason: 'revoked credential' },
  grandhotel: { outcome: 'accepted', reason: 'accepted' },
  'hotel-b': { outcome: 'rejected', reason: 'untrusted issuer' },
}

/** The deployment of a run, written by the setup and read by every agent process. */
export interface Deployment {
  network: { name: string; chainId: number; rpcUrl: string; registry: string }
  /** Address of the StatusList contract. */
  statusList: string
  /** Folder of the actors' databases. */
  dataDir: string
  dids: Record<AgentId | IssuerId, string>
  ports: Ports
}

/** Base URL of a server agent. */
export function agentUrl(deployment: Pick<Deployment, 'ports'>, id: ServerAgentId): string {
  return `http://localhost:${deployment.ports[id]}`
}

/** Display name of a DID of the deployment, or the DID itself. */
export function nameOf(deployment: Deployment, did: string | undefined): string {
  if (!did) return 'unknown'
  for (const [id, value] of Object.entries(deployment.dids)) {
    if (value === did) return id in AGENTS ? AGENTS[id as AgentId].name : ISSUERS[id as IssuerId].name
  }
  return did
}

/** The DIDs of the issuers an agent trusts. */
export function trustedIssuerDids(deployment: Deployment, id: AgentId): string[] {
  return AGENTS[id].trustedIssuers.map((issuer) => deployment.dids[issuer])
}
