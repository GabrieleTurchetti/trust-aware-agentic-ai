/**
 * The agents of the trip: ADK agents without a language model, which answer
 * quotes, conversions and bookings from their catalogue.
 *
 * Every check of the trust layer happens before an agent runs, in the SSI
 * server of the library: the caller's signature over the agent's nonce, and
 * for a booking the delegation chain Alice → AI Assistant → agent and the
 * reservation of the amount under its budgets. The agent reads what was
 * verified (`verifiedCaller`) and checks only its own business: the offer
 * exists, and its price fits in the amount the request authorizes. A refusal
 * fails the task, which releases the reservation.
 *
 * The requests come as JSON: ADK hands the agent the data part of the A2A
 * message as JSON text.
 */
import { BaseAgent, createEvent, type Event, type InvocationContext } from '@google/adk'
import { randomBytes } from 'node:crypto'
import { constraintValueError, type DateRange, formatMoney, type Money } from 'trust-aware-agentic-ai'
import { adkAgentName, verifiedCaller } from 'trust-aware-agentic-ai/adk'
import { SKILL_ACTION } from '../world/actions.js'
import type { AgentProfile } from '../world/cast.js'
import { OFFERS, RATES } from './catalogue.js'

/** An offer, as the agent signs it in its response. */
export interface OfferAnswer {
  type: 'offer'
  agent: string
  offerId: string
  description: string
  price: Money
  city: string
  dates: DateRange
}

export interface ConfirmationAnswer {
  type: 'confirmation'
  agent: string
  bookingRef: string
  offerId: string
  description: string
  price: Money
  traveller: string
  city: string
  dates: DateRange
}

export interface ConversionAnswer {
  type: 'conversion'
  agent: string
  amount: Money
  converted: Money
  rate: number
}

export interface NoOfferAnswer {
  type: 'no-offer'
  agent: string
  reason: string
}

export type AgentAnswer = OfferAnswer | ConfirmationAnswer | ConversionAnswer | NoOfferAnswer

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The first JSON object among the texts of a message. */
export function jsonObjectOf(texts: readonly string[]): Record<string, unknown> | undefined {
  for (const text of texts) {
    try {
      const value: unknown = JSON.parse(text)
      if (isObject(value)) return value
    } catch {
      // Not JSON: the next part.
    }
  }
  return undefined
}

const within = (inner: DateRange, outer: DateRange) => outer.from <= inner.from && inner.to <= outer.to
const round2 = (amount: number) => Math.round(amount * 100) / 100

/** The business of one agent: its catalogue, and what it agrees to do. */
export function answerRequest(profile: AgentProfile, request: Record<string, unknown> | undefined, verified?: ReturnType<typeof verifiedCaller>): AgentAnswer | { error: string } {
  const agent = profile.name
  const offer = OFFERS[profile.id as keyof typeof OFFERS]
  if (!request) return { error: 'expected a JSON request' }

  if (request.request === 'quote') {
    if (!offer) return { type: 'no-offer', agent, reason: 'this agent converts currencies, it sells nothing' }
    if (request.city !== undefined && request.city !== offer.city) return { type: 'no-offer', agent, reason: `no offer for ${String(request.city)}` }
    if (request.dates !== undefined && (constraintValueError('dateRange', request.dates) || !within(offer.dates, request.dates as DateRange))) {
      return { type: 'no-offer', agent, reason: 'no offer for these dates' }
    }
    return { type: 'offer', agent, offerId: offer.offerId, description: offer.description, price: offer.price, city: offer.city, dates: offer.dates }
  }

  if (request.request === 'convert') {
    const rate = typeof request.to === 'string' ? RATES[request.to] : undefined
    if (constraintValueError('money', request.amount) || (request.amount as Money).currency !== 'EUR' || rate === undefined) {
      return { error: 'expected an amount in EUR and a currency to convert it to' }
    }
    const amount = request.amount as Money
    return { type: 'conversion', agent, amount, converted: { amount: round2(amount.amount * rate), currency: request.to as string }, rate }
  }

  if (typeof request.action === 'string') {
    const action = SKILL_ACTION[profile.skill]
    if (!offer || request.action !== action) return { error: `${agent} does not take the action ${request.action}` }
    if (request.offerId !== offer.offerId) return { error: `unknown offer ${String(request.offerId)}` }
    // With the trust layer, what counts is what the server verified against the chain.
    const constraints = (verified?.constraints ?? request.constraints) as Record<string, unknown> | undefined
    if (verified && verified.action !== action) return { error: 'the booking was not verified' }
    const authorized = constraints?.maxAmount
    if (constraintValueError('money', authorized) || (authorized as Money).currency !== offer.price.currency || (authorized as Money).amount < offer.price.amount) {
      return { error: `the price, ${formatMoney(offer.price)}, is above the amount authorized` }
    }
    return {
      type: 'confirmation',
      agent,
      bookingRef: `${offer.offerId.split('-')[0]}-${randomBytes(3).toString('hex').toUpperCase()}`,
      offerId: offer.offerId,
      description: offer.description,
      price: offer.price,
      traveller: typeof constraints?.traveller === 'string' ? constraints.traveller : 'unknown',
      city: offer.city,
      dates: offer.dates,
    }
  }
  return { error: 'expected a quote, a conversion or a booking' }
}

/** One agent of the trip, as an ADK agent. */
export class TravelAgent extends BaseAgent {
  constructor(private readonly profile: AgentProfile) {
    super({ name: adkAgentName(profile.name), description: profile.description })
  }

  protected async *runAsyncImpl(ctx: InvocationContext): AsyncGenerator<Event, void, void> {
    const texts = (ctx.userContent?.parts ?? []).flatMap((part) => (typeof part.text === 'string' ? [part.text] : []))
    const answer = answerRequest(this.profile, jsonObjectOf(texts), verifiedCaller(ctx))
    const base = { invocationId: ctx.invocationId, author: this.name, branch: ctx.branch }
    if ('error' in answer) {
      // A failed task: the server releases what it reserved for it.
      yield createEvent({ ...base, errorCode: 'REFUSED', errorMessage: answer.error })
      return
    }
    yield createEvent({ ...base, content: { role: 'model', parts: [{ text: JSON.stringify(answer) }] } })
  }

  protected async *runLiveImpl(): AsyncGenerator<Event, void, void> {
    throw new Error('no live mode')
  }
}
