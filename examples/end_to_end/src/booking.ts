/**
 * The Booking agent: an ADK agent without an LLM, A2A server for the
 * Assistant and A2A client for the providers. For a trip request it:
 *
 * 1. looks up the `flight-booking` and `hotel-booking` skills in its local
 *    discovery index, built on first use by crawling the on-chain registry;
 * 2. verifies every candidate with the SSI client of the library: Agent Card,
 *    then challenge and presentation, against its fixed list of trusted
 *    issuers (README, phase 3);
 * 3. sends the flight search to the accepted airlines and the hotel search to
 *    the accepted hotels, in parallel, each request signed over the callee's
 *    nonce;
 * 4. picks the cheapest flight and the cheapest room, and answers with the
 *    itinerary and the decision on every candidate.
 *
 * Every decision is deterministic code: discovery, verification and
 * acceptance never depend on what an agent says about itself.
 */
import { BaseAgent, type BaseAgentConfig, createEvent, type Event, type InvocationContext } from '@google/adk'
import type { DiscoveryEntry, DiscoveryIndex } from 'trust-aware-agentic-ai'
import { askRemoteAgent, type SsiClient, type VerifiedAgent, verifiedCaller } from 'trust-aware-agentic-ai/adk'
import { SKILL } from './cast.js'
import {
  type CandidateDecision,
  cheapest,
  type FlightOffer,
  formatOffer,
  type HotelOffer,
  type Itinerary,
  type Offer,
  parseJson,
  parseOffersReply,
  parseTripRequest,
  type TripRequest,
} from './trip.js'

export interface BookingAgentConfig extends BaseAgentConfig {
  client: SsiClient
  /** The local discovery index. */
  discover: () => Promise<DiscoveryIndex>
  /** DIDs of the issuers Booking trusts. */
  trustedIssuers: string[]
  /** Prints one readable step. */
  step: (line: string) => void
  /** Receives the decision on each candidate, e.g. to write it to the event log. */
  onDecision?: (decision: CandidateDecision & { durationMs: number }) => void
  /** Display name of a DID, for the log. */
  nameOf?: (did: string) => string
}

/** `accepted`, `rejected: <reason>`, or the reason alone when nothing was checked. */
export function describeDecision(agent: Pick<VerifiedAgent, 'accepted' | 'reason' | 'checks'>): string {
  if (agent.checks.length === 0) return `${agent.accepted ? 'accepted' : 'rejected'}, ${agent.reason}`
  return agent.accepted ? 'accepted' : `rejected: ${agent.reason}`
}

interface ProviderReply {
  agent: VerifiedAgent
  offers: Offer[]
  note?: string
  error?: string
}

export class BookingAgent extends BaseAgent<BookingAgentConfig> {
  constructor(config: BookingAgentConfig) {
    super(config)
  }

  protected async *runAsyncImpl(ctx: InvocationContext): AsyncGenerator<Event, void, void> {
    const { step } = this.config
    const request = parseTripRequest(parseJson((ctx.userContent?.parts ?? []).map((part) => part.text ?? '').join('')))
    if (!request) throw new Error('expected a trip request: {"type":"trip-request","traveller":…,"flight":{…},"hotel":{…},"budget":{…}}')
    const caller = verifiedCaller(ctx)?.caller
    step(`--- Phase 3: Booking finds ${this.config.client.trust ? 'and verifies its sub-agents' : 'its sub-agents (trust layer off: no checks)'} ---`)
    step(
      `trip request from ${caller ? `${this.config.nameOf?.(caller) ?? caller} (verified)` : 'an unverified caller'}: ` +
        `flight ${request.flight.origin}–${request.flight.destination} ${request.flight.departureDate}` +
        `${request.flight.returnDate ? ` to ${request.flight.returnDate}` : ''}, hotel in ${request.hotel.city} ` +
        `${request.hotel.checkIn} to ${request.hotel.checkOut}, budget €${request.budget.amount}`,
    )

    // 1. Discovery.
    const index = await this.config.discover()
    const flightCandidates = index.lookup(SKILL.flight)
    const hotelCandidates = index.lookup(SKILL.hotel)
    const names = (entries: DiscoveryEntry[]) => entries.map((e) => e.name).join(', ') || 'none'
    step(`Discovery in the local index: ${SKILL.flight} → ${names(flightCandidates)}; ${SKILL.hotel} → ${names(hotelCandidates)}`)

    // 2. Verification of every candidate, in parallel.
    const verify = (candidates: DiscoveryEntry[], skill: string) =>
      Promise.all(candidates.map((c) => this.config.client.verifyAgent(c, { skill, trustedIssuers: this.config.trustedIssuers })))
    const [airlines, hotels] = await Promise.all([verify(flightCandidates, SKILL.flight), verify(hotelCandidates, SKILL.hotel)])
    const decisions: CandidateDecision[] = []
    for (const [agents, skill] of [[airlines, SKILL.flight], [hotels, SKILL.hotel]] as const) {
      for (const agent of agents) {
        const decision: CandidateDecision = { name: agent.name, did: agent.did, skill, accepted: agent.accepted, reason: agent.reason }
        decisions.push(decision)
        this.config.onDecision?.({ ...decision, durationMs: agent.durationMs })
        step(`  ${agent.name}: ${describeDecision(agent)}`)
      }
    }

    // 3. Delegation to the accepted ones, in parallel.
    const acceptedAirlines = airlines.filter((a) => a.accepted)
    const acceptedHotels = hotels.filter((h) => h.accepted)
    step(
      `Delegation: flight search to ${acceptedAirlines.map((a) => a.name).join(', ') || 'nobody'}; ` +
        `hotel search to ${acceptedHotels.map((h) => h.name).join(', ') || 'nobody'}`,
    )
    const [flightReplies, hotelReplies] = await Promise.all([
      Promise.all(acceptedAirlines.map((agent) => this.ask(agent, { type: 'flight-search', ...request.flight }))),
      Promise.all(acceptedHotels.map((agent) => this.ask(agent, { type: 'hotel-search', ...request.hotel }))),
    ])

    // 4. The cheapest offers, and the itinerary.
    const flight = cheapest(flightReplies.flatMap((r) => r.offers).filter((o): o is FlightOffer => o.kind === 'flight'))
    const hotel = cheapest(hotelReplies.flatMap((r) => r.offers).filter((o): o is HotelOffer => o.kind === 'hotel'))
    const itinerary = this.itinerary(request, flight, hotel, decisions)
    step(
      `Itinerary: ${flight ? formatOffer(flight) : 'no flight'}; ${hotel ? formatOffer(hotel) : 'no hotel'}; ` +
        `total €${itinerary.total}${itinerary.withinBudget ? ', within budget' : ` (${itinerary.note})`}`,
    )
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      content: { role: 'model', parts: [{ text: JSON.stringify(itinerary) }] },
    })
  }

  /** Sends one search to a verified provider and reads its offers. */
  private async ask(agent: VerifiedAgent, search: Record<string, unknown>): Promise<ProviderReply> {
    const reply = await askRemoteAgent(this.config.client.remoteAgent(agent), JSON.stringify(search), 'booking')
    const parsed = reply.parts.map((part) => parseOffersReply(parseJson(part))).find((r) => r !== undefined)
    const result: ProviderReply = {
      agent,
      offers: parsed?.offers ?? [],
      ...(parsed?.note ? { note: parsed.note } : {}),
      ...(reply.error !== undefined ? { error: reply.error } : !parsed ? { error: 'no offers in the reply' } : {}),
    }
    const answer = result.error ? `error: ${result.error}` : result.offers.length > 0 ? `${result.offers.length} offers` : `no offers (${result.note})`
    this.config.step(`  ${agent.name} answered in ${reply.durationMs.toFixed(0)} ms: ${answer}`)
    for (const offer of result.offers) this.config.step(`    ${formatOffer(offer)}`)
    return result
  }

  private itinerary(request: TripRequest, flight: FlightOffer | undefined, hotel: HotelOffer | undefined, candidates: CandidateDecision[]): Itinerary {
    const total = (flight?.price ?? 0) + (hotel?.price ?? 0)
    const missing = [!flight ? 'no flight offer' : undefined, !hotel ? 'no hotel offer' : undefined].filter(Boolean)
    const overBudget = total > request.budget.amount
    const note = missing.length > 0 ? missing.join(', ') : overBudget ? `over the budget of €${request.budget.amount}` : undefined
    return {
      type: 'itinerary',
      ...(flight ? { flight } : {}),
      ...(hotel ? { hotel } : {}),
      total,
      currency: 'EUR',
      withinBudget: missing.length === 0 && !overBudget,
      ...(note ? { note } : {}),
      candidates,
    }
  }

  protected async *runLiveImpl(): AsyncGenerator<Event, void, void> {
    throw new Error('live mode is not supported by the Booking agent')
  }
}
