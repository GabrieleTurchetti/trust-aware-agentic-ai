/**
 * The Assistant: Alice's personal agent, an ADK `LlmAgent` with one tool,
 * `book_trip`. The model turns Alice's request into the tool's arguments and
 * words the answer; the tool does the rest with deterministic code (README,
 * phase 1):
 *
 * 1. it derives the skill `travel-booking` from the task and looks it up in
 *    the Assistant's local discovery index;
 * 2. it verifies the candidates with the SSI client of the library: Agent
 *    Card, then challenge and presentation, against the Assistant's trusted
 *    issuers. The first one accepted is chosen;
 * 3. it sends the trip request to it over A2A, signed over its nonce, and
 *    reads the itinerary.
 *
 * The model never sees a credential, a card or a nonce, and its arguments are
 * validated like any other untrusted input.
 */
import { type BaseLlm, FunctionTool, getFunctionCalls, InMemoryRunner, isFinalResponse, LlmAgent } from '@google/adk'
import { type Schema, Type } from '@google/genai'
import type { DiscoveryIndex } from 'trust-aware-agentic-ai'
import { askRemoteAgent, type SsiClient, type VerifiedAgent } from 'trust-aware-agentic-ai/adk'
import { describeDecision } from './booking.js'
import { SKILL } from './cast.js'
import type { BookTripArgs } from './models.js'
import { formatOffer, type Itinerary, parseItinerary, parseJson, parseTripRequest, REQUEST_DATE, type TripRequest } from './trip.js'

export interface AssistantOptions {
  model: BaseLlm
  client: SsiClient
  /** The Assistant's local discovery index. */
  discover: () => Promise<DiscoveryIndex>
  /** DIDs of the issuers the Assistant trusts. */
  trustedIssuers: string[]
  traveller: string
  /** Prints one readable step. */
  step: (line: string) => void
  /** Receives the decision on each candidate, e.g. to write it to the event log. */
  onDecision?: (agent: VerifiedAgent) => void
}

/** What happened during one call of `book_trip`. */
export interface BookTripOutcome {
  request?: TripRequest
  candidates: VerifiedAgent[]
  booking?: VerifiedAgent
  itinerary?: Itinerary
  error?: string
}

const BOOK_TRIP_PARAMETERS: Schema = {
  type: Type.OBJECT,
  properties: {
    origin: { type: Type.STRING, description: 'City of departure, in English, e.g. "Rome"' },
    destination: { type: Type.STRING, description: 'City of arrival, in English, e.g. "Milan"' },
    departureDate: { type: Type.STRING, description: 'Date of the outbound flight, YYYY-MM-DD' },
    returnDate: { type: Type.STRING, description: 'Date of the return flight, YYYY-MM-DD; omit it for a one-way trip' },
    hotelCity: { type: Type.STRING, description: 'City of the hotel, in English' },
    checkIn: { type: Type.STRING, description: 'Check-in date, YYYY-MM-DD' },
    checkOut: { type: Type.STRING, description: 'Check-out date, YYYY-MM-DD' },
    budgetEUR: { type: Type.NUMBER, description: 'Total budget in euros' },
    travellers: { type: Type.INTEGER, description: 'Number of travellers, 1 if not given' },
  },
  required: ['origin', 'destination', 'departureDate', 'hotelCity', 'checkIn', 'checkOut', 'budgetEUR'],
}

const INSTRUCTION = `You are the personal assistant of Alice, a consultant based in Rome.
Today is Monday ${REQUEST_DATE}: a date without a year is its next occurrence from today.
To book a trip, call book_trip exactly once, with the cities in English, the dates as YYYY-MM-DD and the total budget in euros.
The hotel is in the destination; one night means check-out the day after check-in.
book_trip finds a travel booking agent, checks it and asks it for an itinerary.
Then answer Alice in at most four sentences: the flights (airline, numbers, dates and times), the hotel and room, the total price and whether it is within the budget. Use only what book_trip returns.
If the request does not say the cities, the dates or the budget, ask for them instead of calling book_trip.`

/** The tool's arguments as a trip request, or `undefined` if the model produced something invalid. */
export function tripRequestFrom(args: unknown, traveller: string): TripRequest | undefined {
  const a = (typeof args === 'object' && args !== null ? args : {}) as Partial<BookTripArgs>
  return parseTripRequest({
    type: 'trip-request',
    traveller,
    flight: {
      origin: a.origin,
      destination: a.destination,
      departureDate: a.departureDate,
      ...(a.returnDate ? { returnDate: a.returnDate } : {}),
      passengers: a.travellers ?? 1,
    },
    hotel: { city: a.hotelCity, checkIn: a.checkIn, checkOut: a.checkOut, guests: a.travellers ?? 1 },
    budget: { amount: a.budgetEUR, currency: 'EUR' },
  })
}

/** The deterministic part of `book_trip`: discovery, verification, delegation. */
export async function bookTrip(request: TripRequest, options: AssistantOptions): Promise<BookTripOutcome> {
  const { step, client } = options
  const outcome: BookTripOutcome = { request, candidates: [] }
  const index = await options.discover()
  const candidates = index.lookup(SKILL.travel)
  step(`Discovery in the local index: ${SKILL.travel} → ${candidates.map((c) => c.name).join(', ') || 'none'}`)
  for (const candidate of candidates) {
    const agent = await client.verifyAgent(candidate, { skill: SKILL.travel, trustedIssuers: options.trustedIssuers })
    outcome.candidates.push(agent)
    options.onDecision?.(agent)
    step(`  ${agent.name}: ${describeDecision(agent)}`)
    if (agent.accepted) {
      outcome.booking = agent
      break
    }
  }
  if (!outcome.booking) return { ...outcome, error: `no ${SKILL.travel} agent passed the checks` }

  step(`Task request to ${outcome.booking.name}${client.trust ? ', signed over its nonce' : ''}`)
  const reply = await askRemoteAgent(client.remoteAgent(outcome.booking), JSON.stringify(request), 'assistant')
  const itinerary = reply.parts.map((part) => parseItinerary(parseJson(part))).find((i) => i !== undefined)
  if (!itinerary) return { ...outcome, error: reply.error ?? `${outcome.booking.name} did not return an itinerary` }
  step(`${outcome.booking.name} answered in ${reply.durationMs.toFixed(0)} ms`)
  return { ...outcome, itinerary }
}

/** What `book_trip` returns to the model: the itinerary in words, not the protocol details. */
function summaryForModel(outcome: BookTripOutcome): Record<string, unknown> {
  if (outcome.error) return { error: outcome.error }
  const itinerary = outcome.itinerary!
  return {
    bookingAgent: outcome.booking?.name,
    itinerary: {
      flight: itinerary.flight ? formatOffer(itinerary.flight) : null,
      hotel: itinerary.hotel ? formatOffer(itinerary.hotel) : null,
      total: itinerary.total,
      currency: itinerary.currency,
      withinBudget: itinerary.withinBudget,
      ...(itinerary.note ? { note: itinerary.note } : {}),
    },
  }
}

export interface Assistant {
  agent: LlmAgent
  /** One entry per call of `book_trip`. */
  outcomes: BookTripOutcome[]
}

export function createAssistant(options: AssistantOptions): Assistant {
  const outcomes: BookTripOutcome[] = []
  const tool = new FunctionTool({
    name: 'book_trip',
    description:
      'Books a trip: finds a travel booking agent in the local index, checks its Agent Card and credential, ' +
      'and asks it for the cheapest flight and hotel within the budget. Returns the itinerary.',
    parameters: BOOK_TRIP_PARAMETERS,
    execute: async (args: unknown) => {
      const request = tripRequestFrom(args, options.traveller)
      const outcome = request
        ? await bookTrip(request, options)
        : { candidates: [], error: 'invalid arguments: cities, dates as YYYY-MM-DD and a positive budget are required' }
      outcomes.push(outcome)
      return summaryForModel(outcome)
    },
  })
  const agent = new LlmAgent({
    name: 'assistant',
    description: "Alice's personal assistant",
    model: options.model,
    instruction: INSTRUCTION,
    tools: [tool],
    // Gemini only: at most 30 s per attempt, up to 3 attempts on 408, 429 and 5xx answers.
    generateContentConfig: {
      httpOptions: { timeout: 30_000, retryOptions: { attempts: 3, initialDelay: 2, maxDelay: 10 } },
    },
  })
  return { agent, outcomes }
}

/** The model failed, e.g. the LLM API was unavailable. */
export class AssistantError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssistantError'
  }
}

/** Runs the Assistant on one request from Alice and returns its final answer. */
export async function runAssistant(agent: LlmAgent, request: string, step: (line: string) => void = () => {}): Promise<string> {
  const runner = new InMemoryRunner({ agent, appName: 'assistant' })
  let answer = ''
  for await (const event of runner.runEphemeral({ userId: 'alice', newMessage: { role: 'user', parts: [{ text: request }] } })) {
    if (event.errorMessage) throw new AssistantError(event.errorMessage)
    for (const call of getFunctionCalls(event)) step(`The model calls ${call.name}(${JSON.stringify(call.args)})`)
    if (isFinalResponse(event)) {
      answer = (event.content?.parts ?? []).filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim()
    }
  }
  return answer
}
