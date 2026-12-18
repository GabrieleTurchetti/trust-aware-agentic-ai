/**
 * The agents of the trip: ADK agents without a language model, which answer
 * quotes, conversions, bookings and cancellations from their catalogue.
 *
 * Every check of the trust layer happens before an agent runs, in the SSI
 * server of the library: the caller's signature over the agent's nonce, and
 * for a booking the delegation chain Alice → AI Assistant → agent, the
 * arbiter it names (one the agent accepts, among those of Alice's mandate)
 * and the reservation of the amount under its budgets. The agent reads what
 * was verified (`verifiedCaller`) and checks only its own business: the offer
 * exists, its price fits in the amount the request authorizes, it can be
 * refunded if the chain requires it (`refundable: true`), and, under Alice's
 * approval of a plan (D0′), it is the offer and the agent the approval pins,
 * booked once only. Its confirmation names the arbiter of the booking. A
 * refusal fails the task, which releases the reservation. The caller that
 * made a refundable booking may cancel it, in its task: the compensation of
 * a plan that could not be completed.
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
import { BookingStore } from './bookings.js'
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
  refundable: boolean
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
  refundable: boolean
  /** DID of the arbiter of disputes about the booking, as the verified chain names it. */
  arbiter?: string
  /** The hash of Alice's approval (D0′) the booking was made under, if any. */
  approval?: string
}

export interface CancellationAnswer {
  type: 'cancellation'
  agent: string
  bookingRef: string
  refunded: Money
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

export type AgentAnswer = OfferAnswer | ConfirmationAnswer | CancellationAnswer | ConversionAnswer | NoOfferAnswer

/** What an agent knows besides its profile. */
export interface AgentContext {
  /** The agent's own DID: a booking pinned to another agent is refused. */
  did?: string
  /** Its bookings. */
  bookings: BookingStore
  /** For tests: every booking is refused, with this reason (e.g. "fully booked"). */
  failBookings?: string
}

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
export function answerRequest(
  profile: AgentProfile,
  request: Record<string, unknown> | undefined,
  verified: ReturnType<typeof verifiedCaller>,
  context: AgentContext,
): AgentAnswer | { error: string } {
  const agent = profile.name
  const offer = OFFERS[profile.id as keyof typeof OFFERS]
  if (!request) return { error: 'expected a JSON request' }

  if (request.request === 'cancel') {
    const booking = typeof request.bookingRef === 'string' ? context.bookings.byRef(request.bookingRef) : undefined
    if (!booking) return { error: `unknown booking ${String(request.bookingRef)}` }
    if (verified && (booking.caller !== verified.caller || booking.taskId !== verified.taskId)) {
      return { error: `${booking.bookingRef} was not booked by this caller in this task` }
    }
    if (booking.status === 'cancelled') return { error: `${booking.bookingRef} is already cancelled` }
    if (!booking.refundable) return { error: `${booking.bookingRef} cannot be refunded` }
    context.bookings.cancel(booking.bookingRef)
    return { type: 'cancellation', agent, bookingRef: booking.bookingRef, refunded: booking.price }
  }

  if (request.request === 'quote') {
    if (!offer) return { type: 'no-offer', agent, reason: 'this agent converts currencies, it sells nothing' }
    if (request.city !== undefined && request.city !== offer.city) return { type: 'no-offer', agent, reason: `no offer for ${String(request.city)}` }
    if (request.dates !== undefined && (constraintValueError('dateRange', request.dates) || !within(offer.dates, request.dates as DateRange))) {
      return { type: 'no-offer', agent, reason: 'no offer for these dates' }
    }
    const { offerId, description, price, city, dates, refundable } = offer
    return { type: 'offer', agent, offerId, description, price, city, dates, refundable }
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
    if (constraints?.refundable === true && !offer.refundable) return { error: `${offer.offerId} cannot be refunded, and the booking must be refundable` }
    // Alice's approval pins the offer and the agent, for one booking only: its id is the root of the chain.
    if (constraints?.offerId !== undefined && constraints.offerId !== offer.offerId) return { error: `the approval pins the offer ${String(constraints.offerId)}, not ${offer.offerId}` }
    if (constraints?.agent !== undefined && (context.did === undefined || constraints.agent !== context.did)) return { error: 'the approval pins another agent' }
    const approval = constraints?.offerId !== undefined ? verified?.delegations?.[0] : undefined
    const earlier = approval ? context.bookings.byApproval(approval) : undefined
    if (earlier) return { error: `one booking per approval: ${earlier.bookingRef} was already booked under it` }
    if (context.failBookings) return { error: context.failBookings }
    const confirmation: ConfirmationAnswer = {
      type: 'confirmation',
      agent,
      bookingRef: `${offer.offerId.split('-')[0]}-${randomBytes(3).toString('hex').toUpperCase()}`,
      offerId: offer.offerId,
      description: offer.description,
      price: offer.price,
      traveller: typeof constraints?.traveller === 'string' ? constraints.traveller : 'unknown',
      city: offer.city,
      dates: offer.dates,
      refundable: offer.refundable,
      ...(verified?.arbiter ? { arbiter: verified.arbiter } : {}),
      ...(approval ? { approval } : {}),
    }
    context.bookings.add({
      bookingRef: confirmation.bookingRef,
      offerId: offer.offerId,
      price: offer.price,
      refundable: offer.refundable,
      ...(verified?.taskId ? { taskId: verified.taskId } : {}),
      ...(verified ? { caller: verified.caller } : {}),
      ...(approval ? { approval } : {}),
      status: 'confirmed',
    })
    return confirmation
  }
  return { error: 'expected a quote, a conversion, a booking or a cancellation' }
}

export interface TravelAgentOptions {
  /** The agent's own DID, to check the agent an approval pins. */
  did?: string
  /** Where it keeps its bookings (default: in memory). */
  bookings?: BookingStore
  /** For tests: refuse every booking with this reason. */
  failBookings?: string
}

/** One agent of the trip, as an ADK agent. */
export class TravelAgent extends BaseAgent {
  private readonly context: AgentContext

  constructor(
    private readonly profile: AgentProfile,
    options: TravelAgentOptions = {},
  ) {
    super({ name: adkAgentName(profile.name), description: profile.description })
    this.context = {
      bookings: options.bookings ?? new BookingStore(),
      ...(options.did ? { did: options.did } : {}),
      ...(options.failBookings ? { failBookings: options.failBookings } : {}),
    }
  }

  protected async *runAsyncImpl(ctx: InvocationContext): AsyncGenerator<Event, void, void> {
    const texts = (ctx.userContent?.parts ?? []).flatMap((part) => (typeof part.text === 'string' ? [part.text] : []))
    const answer = answerRequest(this.profile, jsonObjectOf(texts), verifiedCaller(ctx), this.context)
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
