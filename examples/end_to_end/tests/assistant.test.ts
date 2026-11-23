/**
 * The parts that need no chain: the rule-based model, the validation of the
 * model's arguments, the catalogues, and the demo without an API key.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { tripRequestFrom } from '../src/assistant.js'
import { DEFAULT_GEMINI_MODEL, geminiFromEnv, MissingApiKeyError, parseTripRequestText } from '../src/models.js'
import { AIRLINES, ALICE_REQUEST, cheapest, formatOffer, HOTELS, searchFlights, searchRooms } from '../src/trip.js'
import { EXAMPLE_ROOT } from './helpers.js'

const ALICE_TRIP = {
  origin: 'Rome',
  destination: 'Milan',
  departureDate: '2026-11-12',
  returnDate: '2026-11-13',
  hotelCity: 'Milan',
  checkIn: '2026-11-12',
  checkOut: '2026-11-13',
  budgetEUR: 500,
}

describe('the Assistant without an LLM', () => {
  it('the rule-based model reads Alice’s request', () => {
    assert.deepEqual(parseTripRequestText(ALICE_REQUEST), ALICE_TRIP)
    assert.deepEqual(parseTripRequestText('One-way flight from Milano to Roma on 20 November, two nights in a hotel, 300 euros, for 2 people'), {
      origin: 'Milan',
      destination: 'Rome',
      departureDate: '2026-11-20',
      hotelCity: 'Rome',
      checkIn: '2026-11-20',
      checkOut: '2026-11-22',
      budgetEUR: 300,
      travellers: 2,
    })
    // Dates without a year are the next ones after the request date (2 November 2026).
    assert.equal(parseTripRequestText('Rome to Milan on 15 October, budget €200')?.departureDate, '2027-10-15')
    assert.equal(parseTripRequestText('Book me a hotel in Milan'), undefined, 'no route, no dates, no budget')
  })

  it('the arguments of the model are validated like any untrusted input', () => {
    const request = tripRequestFrom(ALICE_TRIP, 'Alice')
    assert.deepEqual(request, {
      type: 'trip-request',
      traveller: 'Alice',
      flight: { origin: 'Rome', destination: 'Milan', departureDate: '2026-11-12', returnDate: '2026-11-13', passengers: 1 },
      hotel: { city: 'Milan', checkIn: '2026-11-12', checkOut: '2026-11-13', guests: 1 },
      budget: { amount: 500, currency: 'EUR' },
    })
    assert.equal(tripRequestFrom({ ...ALICE_TRIP, departureDate: '12/11/2026' }, 'Alice'), undefined)
    assert.equal(tripRequestFrom({ ...ALICE_TRIP, budgetEUR: -1 }, 'Alice'), undefined)
    assert.equal(tripRequestFrom({ ...ALICE_TRIP, travellers: 50 }, 'Alice'), undefined)
    assert.equal(tripRequestFrom('book everything', 'Alice'), undefined)
  })
})

describe('the catalogues', () => {
  const search = { origin: 'Rome', destination: 'Milan', departureDate: '2026-11-12', returnDate: '2026-11-13', passengers: 1 }
  const stay = { city: 'Milano', checkIn: '2026-11-12', checkOut: '2026-11-13', guests: 1 }

  it('Airline B and Hotel B are cheaper than ITA and Grand Hotel', () => {
    assert.deepEqual(searchFlights(AIRLINES.ita, search).offers.map((o) => o.price), [240, 265])
    assert.deepEqual(searchFlights(AIRLINES['airline-b'], search).offers.map((o) => o.price), [210, 255])
    assert.deepEqual(searchRooms(HOTELS.grandhotel, stay).offers.map((o) => o.price), [120, 160])
    assert.deepEqual(searchRooms(HOTELS['hotel-b'], stay).offers.map((o) => o.price), [95, 125])
    assert.equal(
      formatOffer(cheapest(searchFlights(AIRLINES.ita, search).offers)!),
      'ITA Airways AZ2010 FCO→LIN 2026-11-12 07:00, AZ2035 LIN→FCO 2026-11-13 19:00: €240',
    )
  })

  it('a provider says why it has no offers', () => {
    assert.equal(searchFlights(AIRLINES.ita, { ...search, destination: 'Florence' }).note, 'ITA Airways does not fly Rome–Florence')
    assert.equal(searchRooms(HOTELS.grandhotel, { ...stay, city: 'Rome' }).note, 'Grand Hotel is in Milan, not in Rome')
    assert.equal(searchRooms(HOTELS.grandhotel, { ...stay, checkOut: '2026-11-12' }).note, 'the check-out date must follow the check-in date')
  })
})

describe('the demo with Gemini', () => {
  it('without an API key, stops with a clear message before starting anything', async () => {
    assert.throws(() => geminiFromEnv({}), MissingApiKeyError)
    assert.throws(() => geminiFromEnv({ GOOGLE_API_KEY: 'your-api-key-here' }), MissingApiKeyError)
    assert.equal(geminiFromEnv({ GOOGLE_API_KEY: 'test' }).model, DEFAULT_GEMINI_MODEL)
    assert.equal(geminiFromEnv({ GOOGLE_API_KEY: 'test', GEMINI_MODEL: 'gemini-test' }).model, 'gemini-test')

    // An empty variable wins over the key in .env, if any.
    const run = promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/demo.ts'], {
      cwd: EXAMPLE_ROOT,
      env: { ...process.env, GOOGLE_API_KEY: '' },
    })
    await assert.rejects(run, (e: { code: number; stdout: string; stderr: string }) => {
      assert.equal(e.code, 1)
      assert.match(e.stderr, /GOOGLE_API_KEY is not set\. Copy \.env\.example to \.env/)
      assert.equal(e.stdout, '', 'nothing starts')
      return true
    })
  })
})
