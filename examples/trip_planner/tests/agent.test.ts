/**
 * The business of the agents, without a chain: what an agent checks itself
 * once its SSI server has verified a request. Alice's approval of a plan
 * (D0′) pins the offer and the agent, for one booking only; under the root
 * of a part, without an approval, nothing is pinned. The caller that made a
 * refundable booking may cancel it, in its task. Each agent keeps its
 * bookings in its own folder.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import type { VerifiedRequestMetadata } from 'trust-aware-agentic-ai/adk'
import { type AgentContext, answerRequest, type ConfirmationAnswer } from '../agents/agent.js'
import { BookingStore } from '../agents/bookings.js'
import { OFFERS } from '../agents/catalogue.js'
import { ACTION } from '../world/actions.js'
import { AGENTS } from '../world/cast.js'
import { tempDir } from './helpers.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })
const did = (n: string) => `did:ethr:0x7a69:0x${n.padStart(40, '0')}`
const ASSISTANT = did('a1')
const HOTEL = did('b1')
const TOURS = did('b2')
const TASK = `0x${'11'.repeat(32)}`
const OTHER_TASK = `0x${'22'.repeat(32)}`
const hotel = OFFERS.hotel!
const tour = OFFERS.tours!

/** A request as the SSI server verified it: the assistant's, in the task, under a chain whose root's hash comes first. */
function verified(fields: Partial<VerifiedRequestMetadata> = {}): VerifiedRequestMetadata {
  return { type: 'verified-request', caller: ASSISTANT, nonce: 'nonce', taskId: TASK, step: 'booking', ...fields }
}

/** A booking of the hotel's offer under the chain `delegations`, with the constraints the server checked against it. */
function hotelBooking(constraints: Record<string, unknown>, delegations: string[], fields: Partial<VerifiedRequestMetadata> = {}) {
  return [{ action: ACTION.hotel, offerId: hotel.offerId, constraints }, verified({ action: ACTION.hotel, constraints, delegations, ...fields })] as const
}

/** The constraints of Alice's approval of the hotel: its root's, narrowed to the offer, and pinned to it and to the agent. */
const approved = { traveller: 'Alice', city: 'London', dates: hotel.dates, maxAmount: hotel.price, offerId: hotel.offerId, agent: HOTEL }

describe('the business of an agent', () => {
  const data = tempDir('agent')

  after(() => data.cleanup())

  it("books the offer Alice's approval pins, from the agent it pins, once only", () => {
    const context: AgentContext = { did: HOTEL, bookings: new BookingStore() }
    const answer = answerRequest(AGENTS.hotel, ...hotelBooking(approved, ['0xapproval', '0xd1']), context) as ConfirmationAnswer
    assert.equal(answer.type, 'confirmation')
    assert.deepEqual([answer.offerId, answer.price, answer.traveller, answer.approval], [hotel.offerId, eur(390), 'Alice', '0xapproval'])
    assert.deepEqual(context.bookings.byApproval('0xapproval'), {
      bookingRef: answer.bookingRef,
      offerId: hotel.offerId,
      price: eur(390),
      refundable: false,
      taskId: TASK,
      caller: ASSISTANT,
      approval: '0xapproval',
      status: 'confirmed',
    })
    // A second booking under the same approval is refused, even with another D1 or in another task.
    const again = `one booking per approval: ${answer.bookingRef} was already booked under it`
    assert.deepEqual(answerRequest(AGENTS.hotel, ...hotelBooking(approved, ['0xapproval', '0xanother-d1']), context), { error: again })
    assert.deepEqual(answerRequest(AGENTS.hotel, ...hotelBooking(approved, ['0xapproval', '0xd1'], { taskId: OTHER_TASK }), context), { error: again })
    // An approval of another offer, or for another agent.
    assert.deepEqual(answerRequest(AGENTS.hotel, ...hotelBooking({ ...approved, offerId: 'HRA-CITY-2N' }, ['0xother', '0xd1']), context), {
      error: `the approval pins the offer HRA-CITY-2N, not ${hotel.offerId}`,
    })
    assert.deepEqual(answerRequest(AGENTS.hotel, ...hotelBooking({ ...approved, agent: did('c3') }, ['0xother', '0xd1']), context), {
      error: 'the approval pins another agent',
    })
    // An agent that does not know its own DID cannot tell: it refuses every pinned booking.
    assert.deepEqual(answerRequest(AGENTS.hotel, ...hotelBooking(approved, ['0xother', '0xd1']), { bookings: new BookingStore() }), {
      error: 'the approval pins another agent',
    })
  })

  it('books under the root of a part, without an approval, with nothing pinned', () => {
    const context: AgentContext = { did: HOTEL, bookings: new BookingStore() }
    const root = { traveller: 'Alice', city: 'London', dates: hotel.dates, maxAmount: eur(450) }
    const first = answerRequest(AGENTS.hotel, ...hotelBooking(root, ['0xroot', '0xd1']), context) as ConfirmationAnswer
    const second = answerRequest(AGENTS.hotel, ...hotelBooking(root, ['0xroot', '0xd1-2']), context) as ConfirmationAnswer
    assert.deepEqual([first.type, second.type], ['confirmation', 'confirmation'])
    assert.notEqual(first.bookingRef, second.bookingRef)
    assert.equal(first.approval, undefined)
    assert.equal(context.bookings.byApproval('0xroot'), undefined)
  })

  it('cancels a refundable booking for the caller that made it, in its task, once; and keeps the bookings in its folder', () => {
    const file = path.join(data.dir, 'bookings', 'tours.json')
    const context: AgentContext = { did: TOURS, bookings: new BookingStore(file) }
    const constraints = { traveller: 'Alice', city: 'London', dates: tour.dates, maxAmount: tour.price, refundable: true }
    const booked = answerRequest(
      AGENTS.tours,
      { action: ACTION.tour, offerId: tour.offerId, constraints },
      verified({ action: ACTION.tour, constraints, delegations: ['0xroot', '0xd1'] }),
      context,
    ) as ConfirmationAnswer
    assert.equal(booked.type, 'confirmation')
    const ref = booked.bookingRef
    const cancel = { request: 'cancel', bookingRef: ref }
    const asCaller = (fields: Partial<VerifiedRequestMetadata> = {}) => verified({ step: 'cancel', ...fields })
    assert.deepEqual(answerRequest(AGENTS.tours, cancel, asCaller({ caller: did('c3') }), context), { error: `${ref} was not booked by this caller in this task` })
    assert.deepEqual(answerRequest(AGENTS.tours, cancel, asCaller({ taskId: OTHER_TASK }), context), { error: `${ref} was not booked by this caller in this task` })
    assert.deepEqual(answerRequest(AGENTS.tours, { request: 'cancel', bookingRef: 'LTA-000000' }, asCaller(), context), { error: 'unknown booking LTA-000000' })
    assert.deepEqual(answerRequest(AGENTS.tours, cancel, asCaller(), context), { type: 'cancellation', agent: 'Local Tours Agent', bookingRef: ref, refunded: eur(60) })
    assert.deepEqual(answerRequest(AGENTS.tours, cancel, asCaller(), context), { error: `${ref} is already cancelled` })
    // Another store on the same file, as after a restart of the agent, reads the cancellation back.
    assert.deepEqual(new BookingStore(file).byRef(ref), {
      bookingRef: ref,
      offerId: tour.offerId,
      price: eur(60),
      refundable: true,
      taskId: TASK,
      caller: ASSISTANT,
      status: 'cancelled',
    })
  })

  it('never cancels a booking that cannot be refunded', () => {
    const context: AgentContext = { did: HOTEL, bookings: new BookingStore() }
    const booked = answerRequest(AGENTS.hotel, ...hotelBooking(approved, ['0xapproval', '0xd1']), context) as ConfirmationAnswer
    const answer = answerRequest(AGENTS.hotel, { request: 'cancel', bookingRef: booked.bookingRef }, verified({ step: 'cancel' }), context)
    assert.deepEqual(answer, { error: `${booked.bookingRef} cannot be refunded` })
    assert.equal(context.bookings.byRef(booked.bookingRef)?.status, 'confirmed')
  })

  it('refuses every booking when told to, for the tests of a plan that fails, after its own checks', () => {
    const context: AgentContext = { did: HOTEL, bookings: new BookingStore(), failBookings: 'no room left for these dates' }
    assert.deepEqual(answerRequest(AGENTS.hotel, ...hotelBooking(approved, ['0xapproval', '0xd1']), context), { error: 'no room left for these dates' })
    assert.deepEqual(answerRequest(AGENTS.hotel, ...hotelBooking({ ...approved, maxAmount: eur(380) }, ['0xapproval', '0xd1']), context), {
      error: 'the price, €390, is above the amount authorized',
    })
    assert.equal(context.bookings.byApproval('0xapproval'), undefined, 'nothing was booked')
    // Quotes are not bookings.
    assert.equal((answerRequest(AGENTS.hotel, { request: 'quote', city: 'London' }, verified({ step: 'quote' }), context) as { type: string }).type, 'offer')
  })
})
