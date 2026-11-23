/**
 * The providers: ITA Airways, Airline B, Grand Hotel and Hotel B. Each one is
 * an ADK agent without an LLM: it reads a search (JSON in the text of the
 * request), answers from its catalogue and replies with the offers as JSON.
 *
 * The agent knows nothing about trust: the SSI layer of the library checks
 * every request before the agent runs, and tells the agent who the verified
 * caller is.
 */
import { BaseAgent, type BaseAgentConfig, createEvent, type Event, type InvocationContext } from '@google/adk'
import { verifiedCaller } from 'trust-aware-agentic-ai/adk'
import type { ProviderId } from './cast.js'
import { AIRLINES, HOTELS, type OffersReply, parseFlightSearch, parseHotelSearch, parseJson, searchFlights, searchRooms } from './trip.js'

export interface ProviderAgentConfig extends BaseAgentConfig {
  provider: ProviderId
  /** Receives one readable line per search. */
  log?: (line: string) => void
  /** Display name of a DID, for the log. */
  nameOf?: (did: string) => string
}

export class ProviderAgent extends BaseAgent<ProviderAgentConfig> {
  constructor(config: ProviderAgentConfig) {
    super(config)
  }

  protected async *runAsyncImpl(ctx: InvocationContext): AsyncGenerator<Event, void, void> {
    const request = parseJson((ctx.userContent?.parts ?? []).map((part) => part.text ?? '').join('')) as Record<string, unknown> | undefined
    const { provider } = this.config
    let reply: OffersReply
    if (provider === 'ita' || provider === 'airline-b') {
      const search = request?.type === 'flight-search' ? parseFlightSearch(request) : undefined
      if (!search) throw new Error('expected a flight search: {"type":"flight-search","origin":…,"destination":…,"departureDate":"YYYY-MM-DD",…}')
      reply = searchFlights(AIRLINES[provider], search)
    } else {
      const search = request?.type === 'hotel-search' ? parseHotelSearch(request) : undefined
      if (!search) throw new Error('expected a hotel search: {"type":"hotel-search","city":…,"checkIn":"YYYY-MM-DD","checkOut":"YYYY-MM-DD",…}')
      reply = searchRooms(HOTELS[provider], search)
    }
    const caller = verifiedCaller(ctx)?.caller
    const who = caller ? `${this.config.nameOf?.(caller) ?? caller} (verified)` : 'an unverified caller'
    const answer = reply.offers.length > 0 ? `${reply.offers.length} offers from €${reply.offers[0]!.price}` : `no offers: ${reply.note}`
    this.config.log?.(`search from ${who}: ${answer}`)
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      content: { role: 'model', parts: [{ text: JSON.stringify(reply) }] },
    })
  }

  protected async *runLiveImpl(): AsyncGenerator<Event, void, void> {
    throw new Error('live mode is not supported by the provider agents')
  }
}
