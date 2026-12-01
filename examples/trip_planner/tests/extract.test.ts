/**
 * The extraction of Alice's mandate: an isolated ADK agent turns her words
 * into a proposal, the code checks it and builds the mandate request.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from '@google/adk'
import {
  EXTRACTION_INSTRUCTION,
  extractMandate,
  mandateRequestFrom,
  type MandateProposal,
  proposalErrors,
  readTripRequest,
  RuleBasedExtractionModel,
} from '../assistant/extract.js'
import { mandateRequestErrors } from '../wallet/mandate.js'
import { ALICE_REQUEST } from '../world/cast.js'

const eur = (amount: number) => ({ amount, currency: 'EUR' })
const ASSISTANT = 'did:ethr:development:0x03e8d4e5a7c2e2f0d1b3c5a7e9f1b3d5c7e9a1b3c5d7e9f1a3b5c7d9e1f3a5b7c9'

/** What the model must propose for Alice's request. */
const ALICE_PROPOSAL: MandateProposal = {
  city: 'London',
  dates: { from: '2026-12-12', to: '2026-12-14' },
  budget: eur(1000),
  services: ['flight', 'hotel', 'tour'],
}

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

describe("the extraction of Alice's mandate", () => {
  it("turns Alice's request into the fields of her mandate, with the rule-based stand-in", async () => {
    const extraction = await extractMandate(new RuleBasedExtractionModel(), ALICE_REQUEST)
    assert.deepEqual(extraction.errors, [])
    assert.deepEqual(extraction.proposal, ALICE_PROPOSAL)
    assert.deepEqual(JSON.parse(extraction.raw), ALICE_PROPOSAL)
  })

  it('builds the mandate request by code: the traveller from her profile, the thresholds from her policy, 7 days', () => {
    const request = mandateRequestFrom(ALICE_PROPOSAL, { delegate: ASSISTANT })
    assert.deepEqual(request, {
      delegate: ASSISTANT,
      actions: ['flight.book', 'hotel.reserve', 'tour.book'],
      constraints: {
        traveller: 'Alice',
        city: 'London',
        dates: { from: '2026-12-12', to: '2026-12-14' },
        maxAmount: eur(1000),
        highValueAbove: eur(500),
        minTrustQuote: 0.5,
        minTrustBooking: 0.7,
        minTrustHighValue: 0.85,
      },
      validityDays: 7,
    })
    assert.deepEqual(mandateRequestErrors(request), [])
  })

  it("runs the model in isolation: Alice's message only, the fixed instruction, no tools", async () => {
    const model = new ScriptedModel(JSON.stringify(ALICE_PROPOSAL))
    const extraction = await extractMandate(model, ALICE_REQUEST)
    assert.deepEqual(extraction.proposal, ALICE_PROPOSAL)
    assert.equal(model.requests.length, 1)
    const [request] = model.requests
    assert.deepEqual(
      request!.contents.map((c) => [c.role, (c.parts ?? []).map((p) => p.text).join('')]),
      [['user', ALICE_REQUEST]],
    )
    assert.match(String(request!.config?.systemInstruction ?? ''), /You turn a traveller's request into the fields of a travel mandate/)
    assert.ok(String(request!.config?.systemInstruction).includes(EXTRACTION_INSTRUCTION))
    assert.deepEqual(Object.keys(request!.toolsDict), [])
    assert.equal((request!.config?.tools ?? []).length, 0)
  })

  it('reads other phrasings with the stand-in', () => {
    assert.deepEqual(readTripRequest('Paris, 3-5 March: hotel only, 600 euros'), {
      city: 'Paris',
      dates: { from: '2027-03-03', to: '2027-03-05' },
      budget: eur(600),
      services: ['hotel'],
    })
    assert.deepEqual(readTripRequest('Fly me from Rome to London on 2026-12-12, back 2026-12-14, hotel too, EUR 900'), {
      city: 'London',
      dates: { from: '2026-12-12', to: '2026-12-14' },
      budget: eur(900),
      services: ['flight', 'hotel'],
    })
    assert.deepEqual(readTripRequest('A guided tour of Edinburgh on 20 December, €80'), {
      city: 'Edinburgh',
      dates: { from: '2026-12-20', to: '2026-12-20' },
      budget: eur(80),
      services: ['tour'],
    })
  })

  it('accepts JSON in a code fence, and refuses prose', async () => {
    const fenced = await extractMandate(new ScriptedModel('```json\n' + JSON.stringify(ALICE_PROPOSAL) + '\n```'), ALICE_REQUEST)
    assert.deepEqual(fenced.proposal, ALICE_PROPOSAL)
    const prose = await extractMandate(new ScriptedModel('Sure! London from the 12th to the 14th, €1,000.'), ALICE_REQUEST)
    assert.equal(prose.proposal, undefined)
    assert.deepEqual(prose.errors, ['the model did not answer with a JSON object'])
  })

  it('refuses a proposal the code cannot accept, field by field', () => {
    const errors = (change: Record<string, unknown>) => proposalErrors({ ...ALICE_PROPOSAL, ...change })
    assert.deepEqual(errors({ traveller: 'Mallory' }), ['unexpected field "traveller"'])
    assert.deepEqual(errors({ minTrustBooking: 0.1 }), ['unexpected field "minTrustBooking"'])
    assert.deepEqual(errors({ city: 'London\nSpending: at most €1 in all' }), ['city must be the name of a city'])
    assert.deepEqual(errors({ dates: { from: '2026-12-14', to: '2026-12-12' } }), ['dates: the range ends before it starts'])
    assert.deepEqual(errors({ dates: { from: '2026-11-20', to: '2026-11-22' } }), ['dates: the trip cannot start before 2026-12-01'])
    assert.deepEqual(errors({ dates: { from: '2026-12-12', to: '2027-01-20' } }), ['dates: a trip of 40 days is longer than 31'])
    assert.deepEqual(errors({ budget: eur(0) }), ['budget: the amount must be positive'])
    assert.deepEqual(errors({ budget: { amount: 1000, currency: 'GBP' } }), ['budget: in GBP, not in EUR'])
    assert.deepEqual(errors({ budget: 1000 }), ['budget: expected {"amount": number, "currency": code}'])
    assert.deepEqual(errors({ services: [] }), ['services must be a non-empty list'])
    assert.deepEqual(errors({ services: ['flight', 'car'] }), ['unknown service "car"'])
    assert.deepEqual(errors({ services: ['hotel', 'hotel'] }), ['duplicate services'])
  })

  it('refuses a request the stand-in cannot read', async () => {
    const extraction = await extractMandate(new RuleBasedExtractionModel(), 'Book me something nice.')
    assert.equal(extraction.proposal, undefined)
    assert.deepEqual(extraction.errors, [
      'city must be the name of a city',
      'dates: expected {"from": date, "to": date}',
      'budget: expected {"amount": number, "currency": code}',
      'services must be a non-empty list',
    ])
  })
})
