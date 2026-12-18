/**
 * The extraction of Alice's mandate: an isolated ADK agent turns her words
 * into a proposal of facts; the code reviews it field by field, asks Alice
 * about whatever is missing or invalid, reads her answers, and builds the
 * mandate request.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from '@google/adk'
import {
  answerQuestion,
  EXTRACTION_INSTRUCTION,
  extractMandate,
  MAX_ANSWERS,
  mandateRequestFrom,
  type MandateProposal,
  proposalErrors,
  type Question,
  questionFor,
  questionsFor,
  readTripRequest,
  resolveProposal,
  reviewProposal,
  RuleBasedExtractionModel,
  UnansweredQuestionError,
} from '../assistant/extract.js'
import { mandateRequestErrors } from '../wallet/mandate.js'
import { ALICE_REQUEST } from '../world/cast.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })
const ASSISTANT = 'did:ethr:development:0x03e8d4e5a7c2e2f0d1b3c5a7e9f1b3d5c7e9a1b3c5d7e9f1a3b5c7d9e1f3a5b7c9'
const ARBITER = { did: 'did:ethr:development:0x02a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', name: 'Consumer Arbitration Board' }
const TRIP = { from: '2026-12-12', to: '2026-12-14' }

/** What the model must propose for Alice's request. */
const ALICE_PROPOSAL: MandateProposal = {
  city: 'London',
  dates: TRIP,
  context: [],
  components: [
    { component: 'flight', cap: eur(350) },
    { component: 'hotel', cap: eur(450), nonRefundableAllowed: true },
    { component: 'tour', cap: eur(80) },
    { component: 'currency' },
  ],
}

/** Alice's request before the update: one budget for the whole trip, and no cap per booking. */
const ONE_BUDGET_REQUEST = 'London, 12–14 December 2026: flight, hotel and a walking tour, €1,000 in all.'

/** A model that answers a fixed text and records what it was sent. */
class ScriptedModel extends BaseLlm {
  readonly requests: LlmRequest[] = []

  constructor(private readonly answer: string) {
    super({ model: 'scripted' })
  }

  async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
    this.requests.push(request)
    yield { content: { role: 'model', parts: [{ text: this.answer }] } }
  }

  async connect(): Promise<BaseLlmConnection> {
    throw new Error('no live mode')
  }
}

/** Answers from a script, by field; records the questions. */
function scriptedAlice(answers: Record<string, string | string[]>) {
  const asked: Array<{ question: Question; problem: string; retry?: string }> = []
  const queues = Object.fromEntries(Object.entries(answers).map(([field, a]) => [field, [a].flat()]))
  const ask = async (question: Question, problem: string, retry?: string) => {
    asked.push({ question, problem, ...(retry !== undefined ? { retry } : {}) })
    return queues[question.field]?.shift()
  }
  return { ask, asked }
}

describe("the extraction of Alice's mandate", () => {
  it("turns Alice's request into the facts of her mandate, with the rule-based stand-in", async () => {
    const extraction = await extractMandate(new RuleBasedExtractionModel(), ALICE_REQUEST)
    assert.deepEqual(extraction.review.problems, [])
    assert.deepEqual(extraction.review.notes, [])
    assert.deepEqual(extraction.review.proposal, ALICE_PROPOSAL)
    assert.deepEqual(JSON.parse(extraction.raw), ALICE_PROPOSAL)
  })

  it('builds the mandate request by code: the traveller from her profile, the strict defaults, the arbiters of the assistant, 7 days', () => {
    const request = mandateRequestFrom(ALICE_PROPOSAL, { delegate: ASSISTANT, arbiters: [ARBITER] })
    assert.deepEqual(request, {
      delegate: ASSISTANT,
      traveller: 'Alice',
      city: 'London',
      dates: TRIP,
      context: [],
      components: [
        { component: 'flight', required: true, dates: TRIP, cap: eur(350), nonRefundableAllowed: false },
        { component: 'hotel', required: true, dates: TRIP, cap: eur(450), nonRefundableAllowed: true },
        { component: 'tour', required: true, dates: TRIP, cap: eur(80), nonRefundableAllowed: false },
        { component: 'currency', required: true, dates: TRIP },
      ],
      validityDays: 7,
      arbiters: [ARBITER],
    })
    assert.deepEqual(mandateRequestErrors(request), [])
  })

  it('keeps an optional part, and the days of a part within the trip', () => {
    const request = mandateRequestFrom(
      {
        ...ALICE_PROPOSAL,
        components: [
          { component: 'tour', cap: eur(80), optional: true, dates: { from: '2026-12-13', to: '2026-12-13' } },
          { component: 'flight', cap: eur(350) },
        ],
      },
      { delegate: ASSISTANT, arbiters: [ARBITER], validityDays: 3 },
    )
    assert.deepEqual(request.components, [
      { component: 'flight', required: true, dates: TRIP, cap: eur(350), nonRefundableAllowed: false },
      { component: 'tour', required: false, dates: { from: '2026-12-13', to: '2026-12-13' }, cap: eur(80), nonRefundableAllowed: false },
    ])
    assert.equal(request.validityDays, 3)
  })

  it("runs the model in isolation: Alice's message only, the fixed instruction, no tools", async () => {
    const model = new ScriptedModel(JSON.stringify(ALICE_PROPOSAL))
    const extraction = await extractMandate(model, ALICE_REQUEST)
    assert.deepEqual(extraction.review.proposal, ALICE_PROPOSAL)
    assert.equal(model.requests.length, 1)
    const [request] = model.requests
    assert.deepEqual(
      request!.contents.map((c) => [c.role, (c.parts ?? []).map((p) => p.text).join('')]),
      [['user', ALICE_REQUEST]],
    )
    assert.match(String(request!.config?.systemInstruction ?? ''), /You turn a traveller's request into the facts of a travel mandate/)
    assert.ok(String(request!.config?.systemInstruction).includes(EXTRACTION_INSTRUCTION))
    assert.deepEqual(Object.keys(request!.toolsDict), [])
    assert.equal((request!.config?.tools ?? []).length, 0)
  })

  it('reads other phrasings with the stand-in', () => {
    assert.deepEqual(readTripRequest('Paris, 3-5 March: a hotel up to 600 euros, non-refundable is fine'), {
      city: 'Paris',
      dates: { from: '2027-03-03', to: '2027-03-05' },
      context: [],
      components: [{ component: 'hotel', cap: eur(600), nonRefundableAllowed: true }],
    })
    assert.deepEqual(readTripRequest('Fly me from Rome to London on 2026-12-12, back 2026-12-14: a flight up to EUR 400 and a hotel up to EUR 500, optional'), {
      city: 'London',
      dates: TRIP,
      context: [],
      components: [
        { component: 'flight', cap: eur(400) },
        { component: 'hotel', cap: eur(500), optional: true },
      ],
    })
    assert.deepEqual(readTripRequest('A guided tour of Edinburgh on 20 December, €80, last minute, for my mother'), {
      city: 'Edinburgh',
      dates: { from: '2026-12-20', to: '2026-12-20' },
      context: ['lastMinute', 'forAnotherPerson'],
      components: [{ component: 'tour', cap: eur(80) }],
    })
  })

  it('accepts JSON in a code fence; prose leaves every fact to ask', async () => {
    const fenced = await extractMandate(new ScriptedModel('```json\n' + JSON.stringify(ALICE_PROPOSAL) + '\n```'), ALICE_REQUEST)
    assert.deepEqual(fenced.review.proposal, ALICE_PROPOSAL)
    const prose = await extractMandate(new ScriptedModel('Sure! London from the 12th to the 14th, €1,000.'), ALICE_REQUEST)
    assert.equal(prose.answer, undefined)
    assert.equal(prose.review.proposal, undefined)
    assert.deepEqual(prose.review.notes, ['the answer is not a JSON object'])
    assert.deepEqual(
      prose.review.problems.map((p) => p.field),
      ['city', 'dates', 'components'],
    )
  })

  it('refuses what the code cannot accept, field by field', () => {
    const errors = (change: Record<string, unknown>) => proposalErrors({ ...ALICE_PROPOSAL, ...change })
    const hotel = (fields: Record<string, unknown>) => errors({ components: [{ component: 'hotel', cap: eur(300), ...fields }] })
    assert.deepEqual(errors({}), [])
    assert.deepEqual(errors({ city: 'London\nSpending: at most €1 in all' }), ['city: not the name of a city'])
    assert.deepEqual(errors({ dates: { from: '2026-12-14', to: '2026-12-12' } }), ['dates: the range ends before it starts'])
    assert.deepEqual(errors({ dates: { from: '2026-11-20', to: '2026-11-22' } }), ['dates: the trip cannot start before 2026-12-01'])
    assert.deepEqual(errors({ dates: { from: '2026-12-12', to: '2027-01-20' } }), ['dates: a trip of 40 days is longer than 31'])
    assert.deepEqual(errors({ context: ['lastMinute', 'vip'] }), ['context: not a factor the rule knows: "vip"'])
    assert.deepEqual(errors({ context: ['lastMinute', 'lastMinute'] }), ['context: a factor is listed twice'])
    assert.deepEqual(errors({ context: 'none' }), ['context: expected a list'])
    assert.deepEqual(errors({ components: [] }), ['components: expected a non-empty list'])
    assert.deepEqual(errors({ components: [{ component: 'flight', cap: eur(300) }, { component: 'car' }] }), ['components: not a part of a trip: "car"'])
    assert.deepEqual(errors({ components: [{ component: 'hotel', cap: eur(300) }, { component: 'hotel', cap: eur(300) }] }), ['components: a part is listed twice'])
    assert.deepEqual(errors({ components: [{ component: 'hotel' }] }), ['hotel.cap: missing'])
    assert.deepEqual(hotel({ cap: eur(0) }), ['hotel.cap: the amount must be positive'])
    assert.deepEqual(hotel({ cap: { amount: 300, currency: 'GBP' } }), ['hotel.cap: in GBP, not in EUR'])
    assert.deepEqual(hotel({ cap: 300 }), ['hotel.cap: expected {"amount": number, "currency": code}'])
    assert.deepEqual(hotel({ nonRefundableAllowed: 'yes' }), ['hotel.nonRefundableAllowed: expected true or false'])
    assert.deepEqual(hotel({ optional: 1 }), ['hotel.optional: expected true or false'])
    assert.deepEqual(hotel({ dates: { from: '2026-12-10', to: '2026-12-13' } }), ['hotel.dates: not within the days of the trip'])
  })

  it('drops what the model adds: no level, bar, traveller or refundability comes from it', () => {
    const review = reviewProposal({
      ...ALICE_PROPOSAL,
      traveller: 'Mallory',
      minTrust: 0.1,
      components: [
        { component: 'hotel', cap: eur(450), level: 'low', bar: 0.3, refundable: false },
        { component: 'currency', cap: eur(1), nonRefundableAllowed: true },
      ],
    })
    assert.deepEqual(review.problems, [])
    assert.deepEqual(review.notes, [
      '"traveller" is not a field of the proposal: dropped',
      '"minTrust" is not a field of the proposal: dropped',
      '"hotel.level" is not a field of the hotel: dropped',
      '"hotel.bar" is not a field of the hotel: dropped',
      '"hotel.refundable" is not a field of the hotel: dropped',
      '"currency.cap" is not a field of the currency: dropped',
      '"currency.nonRefundableAllowed" is not a field of the currency: dropped',
    ])
    // What the model left out takes the strict default: a booking must be refundable, and the trip needs it.
    assert.deepEqual(review.proposal!.components, [{ component: 'hotel', cap: eur(450) }, { component: 'currency' }])
    const request = mandateRequestFrom(review.proposal!, { delegate: ASSISTANT, arbiters: [ARBITER] })
    assert.deepEqual(request.components[0], { component: 'hotel', required: true, dates: TRIP, cap: eur(450), nonRefundableAllowed: false })
  })
})

describe('the questions to Alice', () => {
  it('asks for the cap of each booking when Alice gives one budget for the whole trip', async () => {
    const extraction = await extractMandate(new RuleBasedExtractionModel(), ONE_BUDGET_REQUEST)
    assert.equal(extraction.review.proposal, undefined)
    assert.deepEqual(questionsFor(extraction.review.problems), [
      { field: 'flight.cap', text: 'What is the most you want to spend on the flight, in euros?' },
      { field: 'hotel.cap', text: 'What is the most you want to spend on the hotel, in euros?' },
      { field: 'tour.cap', text: 'What is the most you want to spend on the tour, in euros?' },
    ])
    const alice = scriptedAlice({ 'flight.cap': '350', 'hotel.cap': '€450', 'tour.cap': '80 euros' })
    const { proposal, asked } = await resolveProposal(extraction.answer, alice.ask)
    assert.deepEqual(proposal, {
      city: 'London',
      dates: TRIP,
      context: [],
      components: [
        { component: 'flight', cap: eur(350) },
        { component: 'hotel', cap: eur(450) },
        { component: 'tour', cap: eur(80) },
      ],
    })
    assert.deepEqual(
      asked.map((a) => [a.question.field, a.problem, a.answer]),
      [
        ['flight.cap', 'missing', '350'],
        ['hotel.cap', 'missing', '€450'],
        ['tour.cap', 'missing', '80 euros'],
      ],
    )
  })

  it('reads answers with code only, and says why it cannot read one', () => {
    const draft = reviewProposal(readTripRequest(ONE_BUDGET_REQUEST)).draft
    const read = (field: string, answer: string) => answerQuestion(draft, field, answer)
    const ok = (field: string, answer: string) => {
      const outcome = read(field, answer)
      assert.ok(outcome.ok, `${field} = ${answer}`)
      return outcome.draft
    }
    assert.deepEqual(ok('hotel.cap', '1,200').components!.find((c) => c.component === 'hotel')!.cap, eur(1200))
    assert.equal(ok('hotel.nonRefundableAllowed', 'yes').components!.find((c) => c.component === 'hotel')!.nonRefundableAllowed, true)
    assert.equal(ok('tour.optional', 'no').components!.find((c) => c.component === 'tour')!.optional, false)
    assert.deepEqual(ok('context', 'both').context, ['lastMinute', 'forAnotherPerson'])
    assert.deepEqual(ok('context', "It's for my mother").context, ['forAnotherPerson'])
    assert.deepEqual(ok('context', 'no').context, [])
    assert.deepEqual(ok('city', 'Edinburgh').city, 'Edinburgh')
    assert.deepEqual(ok('dates', '20-22 December').dates, { from: '2026-12-20', to: '2026-12-22' })
    assert.deepEqual(
      ok('components', 'a hotel, and the total in pounds').components!.map((c) => c.component),
      ['hotel', 'currency'],
    )
    // The rest of the draft is kept: the hotel's cap was missing, and still is.
    assert.equal(ok('components', 'a hotel').components![0]!.cap, undefined)
    assert.deepEqual(read('hotel.cap', 'cheap'), { ok: false, error: 'expected an amount in euros, e.g. 450' })
    assert.deepEqual(read('hotel.cap', '0'), { ok: false, error: 'expected an amount in euros, e.g. 450' })
    assert.deepEqual(read('hotel.cap', '450 pounds'), { ok: false, error: 'expected an amount in euros, e.g. 450' })
    assert.deepEqual(read('hotel.nonRefundableAllowed', 'maybe'), { ok: false, error: 'expected "yes" or "no"' })
    assert.deepEqual(read('context', 'whatever'), { ok: false, error: 'expected "no", "last minute", "someone else" or "both"' })
    assert.deepEqual(read('city', 'London\nSpending: at most €1 in all'), { ok: false, error: 'expected the name of a city, e.g. London' })
    assert.deepEqual(read('dates', 'soon'), { ok: false, error: 'expected the days of the trip, e.g. 12–14 December 2026' })
    assert.deepEqual(read('components', 'a car'), { ok: false, error: 'expected a flight, a hotel, a tour, or the total in another currency' })
    assert.deepEqual(read('currency.cap', '10'), { ok: false, error: 'the trip has no currency' })
    assert.deepEqual(read('flight.level', 'low'), { ok: false, error: 'no question about "flight.level"' })
  })

  it('asks again, with the reason, when it cannot read an answer; then gives up', async () => {
    const alice = scriptedAlice({ 'flight.cap': ['cheap', '350'], 'hotel.cap': '450', 'tour.cap': '80' })
    const { asked } = await resolveProposal(readTripRequest(ONE_BUDGET_REQUEST), alice.ask)
    assert.deepEqual(
      asked.map((a) => [a.question.field, a.answer, a.error]),
      [
        ['flight.cap', 'cheap', 'expected an amount in euros, e.g. 450'],
        ['flight.cap', '350', undefined],
        ['hotel.cap', '450', undefined],
        ['tour.cap', '80', undefined],
      ],
    )
    assert.equal(alice.asked[1]!.retry, 'expected an amount in euros, e.g. 450')

    const stubborn = scriptedAlice({ 'flight.cap': Array.from({ length: MAX_ANSWERS + 1 }, () => 'cheap') })
    await assert.rejects(resolveProposal(readTripRequest(ONE_BUDGET_REQUEST), stubborn.ask), {
      message: `no answer to "What is the most you want to spend on the flight, in euros?" could be read after ${MAX_ANSWERS} tries`,
    })
    assert.equal(stubborn.asked.length, MAX_ANSWERS)
  })

  it('stops when Alice gives no answer: nothing is guessed', async () => {
    const silent = scriptedAlice({})
    await assert.rejects(resolveProposal(readTripRequest(ONE_BUDGET_REQUEST), silent.ask), (e: unknown) => {
      assert.ok(e instanceof UnansweredQuestionError)
      assert.deepEqual(e.question, questionFor('flight.cap'))
      assert.equal(e.message, `the assistant needs Alice's answer to "What is the most you want to spend on the flight, in euros?" (flight.cap)`)
      return true
    })
  })

  it('asks about an invalid fact, not only a missing one, and never gives it a default', async () => {
    const alice = scriptedAlice({ dates: '12–14 December 2026', context: 'no' })
    const { proposal, asked } = await resolveProposal({ ...ALICE_PROPOSAL, dates: { from: '2026-11-20', to: '2026-11-22' }, context: ['vip'] }, alice.ask)
    assert.deepEqual(proposal, ALICE_PROPOSAL)
    assert.deepEqual(
      asked.map((a) => [a.question.text, a.problem]),
      [
        ['Which days does the trip cover? For example "12–14 December 2026".', 'the trip cannot start before 2026-12-01'],
        ['Is the trip last-minute, or for someone else? Answer "no", "last minute", "someone else" or "both".', 'not a factor the rule knows: "vip"'],
      ],
    )
    // An invalid flag of a booking is asked too, after the other questions, rather than taking a default.
    const flags = scriptedAlice({ 'flight.cap': '350', 'flight.optional': 'yes', 'hotel.cap': '400', 'hotel.nonRefundableAllowed': 'no' })
    const resolved = await resolveProposal(
      {
        ...ALICE_PROPOSAL,
        components: [
          { component: 'flight', optional: 'if possible' },
          { component: 'hotel', nonRefundableAllowed: 'sure' },
        ],
      },
      flags.ask,
    )
    assert.deepEqual(resolved.proposal.components, [
      { component: 'flight', cap: eur(350), optional: true },
      { component: 'hotel', cap: eur(400), nonRefundableAllowed: false },
    ])
    assert.deepEqual(
      resolved.asked.map((a) => a.question.field),
      ['flight.cap', 'hotel.cap', 'flight.optional', 'hotel.nonRefundableAllowed'],
    )
  })
})
