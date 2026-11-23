/**
 * The two models the Assistant can use:
 * - Gemini, configured from environment variables, for the demo;
 * - a rule-based model, deterministic and offline, for the tests and for
 *   `npm run demo -- --deterministic`. It is an ADK `BaseLlm`, so the agent,
 *   its tool and the A2A traffic are exactly those of the Gemini run.
 *
 * Either way the model only turns Alice's words into the arguments of the
 * `book_trip` tool and words the answer. It takes no trust decision.
 */
import { BaseLlm, type BaseLlmConnection, Gemini, type LlmRequest, type LlmResponse } from '@google/adk'
import { REQUEST_DATE } from './trip.js'

/** Not ADK 2.5.0's own default (gemini-2.5-flash), which the Gemini API refuses to new users. */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash'

/** The value of GOOGLE_API_KEY in .env.example. */
const PLACEHOLDER_KEY = 'your-api-key-here'

export class MissingApiKeyError extends Error {
  constructor() {
    super(
      'GOOGLE_API_KEY is not set. Copy .env.example to .env and put your Gemini API key in it, ' +
        'or run the demo without an LLM: npm run demo -- --deterministic',
    )
    this.name = 'MissingApiKeyError'
  }
}

/** Gemini with the key in GOOGLE_API_KEY and the model in GEMINI_MODEL (default {@link DEFAULT_GEMINI_MODEL}). */
export function geminiFromEnv(env: Record<string, string | undefined> = process.env): Gemini {
  const apiKey = env.GOOGLE_API_KEY?.trim()
  if (!apiKey || apiKey === PLACEHOLDER_KEY) throw new MissingApiKeyError()
  return new Gemini({ model: env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL, apiKey })
}

// ---------------------------------------------------------------------------
// Rule-based model
// ---------------------------------------------------------------------------

/** Arguments of the Assistant's `book_trip` tool. */
export interface BookTripArgs {
  origin: string
  destination: string
  departureDate: string
  returnDate?: string
  hotelCity: string
  checkIn: string
  checkOut: string
  budgetEUR: number
  travellers?: number
}

const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const CITIES: Record<string, string> = {
  rome: 'Rome',
  roma: 'Rome',
  milan: 'Milan',
  milano: 'Milan',
  naples: 'Naples',
  napoli: 'Naples',
  turin: 'Turin',
  torino: 'Turin',
  venice: 'Venice',
  venezia: 'Venice',
  florence: 'Florence',
  firenze: 'Florence',
}
const pad = (n: number) => String(n).padStart(2, '0')

/** The next date with this day and month on or after `today` (YYYY-MM-DD). */
function nextOccurrence(day: number, monthName: string, today: string): string {
  const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) + 1
  let year = Number(today.slice(0, 4))
  if (`${year}-${pad(month)}-${pad(day)}` < today) year += 1
  return `${year}-${pad(month)}-${pad(day)}`
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 24 * 3600 * 1000).toISOString().slice(0, 10)
}

/** The dates in the text, in order: ISO dates, "12–13 November", "12 November", "November 12". */
function findDates(text: string, today: string): string[] {
  const iso = [...text.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)].map((m) => m[1]!)
  if (iso.length > 0) return iso
  const range = text.match(new RegExp(`\\b(\\d{1,2})\\s*(?:–|—|-|to|and)\\s*(\\d{1,2})\\s+${MONTH}\\b`, 'i'))
  if (range) return [nextOccurrence(Number(range[1]), range[3]!, today), nextOccurrence(Number(range[2]), range[3]!, today)]
  const dayFirst = [...text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b`, 'gi'))]
  if (dayFirst.length > 0) return dayFirst.map((m) => nextOccurrence(Number(m[1]), m[2]!, today))
  const monthFirst = [...text.matchAll(new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'gi'))]
  return monthFirst.map((m) => nextOccurrence(Number(m[2]), m[1]!, today))
}

const NUMBERS: Record<string, number> = { one: 1, a: 1, two: 2, three: 3, four: 4, five: 5 }

/**
 * Reads a trip from a request in English, such as Alice's: the first two
 * cities are origin and destination, the first two dates departure and
 * return, the hotel is in the destination from the departure date for the
 * nights asked (until the return date by default), and the budget is the
 * amount in euros. Returns `undefined` when cities, dates or budget are missing.
 */
export function parseTripRequestText(text: string, today: string = REQUEST_DATE): BookTripArgs | undefined {
  const cities: string[] = []
  for (const match of text.matchAll(new RegExp(`\\b(${Object.keys(CITIES).join('|')})\\b`, 'gi'))) {
    const city = CITIES[match[1]!.toLowerCase()]!
    if (!cities.includes(city)) cities.push(city)
  }
  const dates = findDates(text, today)
  const budget = text.match(/(?:€|eur(?:os?)?\s*)(\d+(?:[.,]\d+)?)|(\d+(?:[.,]\d+)?)\s*(?:€|euros?|eur)\b/i)
  if (cities.length < 2 || dates.length === 0 || !budget) return undefined
  const oneWay = /\bone[\s-]way\b/i.test(text)
  const returnDate = dates.length > 1 && !oneWay ? dates[1]! : undefined
  const nightsMatch = text.match(/\b(\d|one|a|two|three|four|five)\s+nights?\b/i)
  const nights = nightsMatch ? (NUMBERS[nightsMatch[1]!.toLowerCase()] ?? Number(nightsMatch[1])) : undefined
  const checkOut = nights !== undefined ? addDays(dates[0]!, nights) : (returnDate ?? addDays(dates[0]!, 1))
  const travellers = text.match(/\bfor\s+(\d)\s+(?:people|persons|passengers|travell?ers|adults)\b/i)
  return {
    origin: cities[0]!,
    destination: cities[1]!,
    departureDate: dates[0]!,
    ...(returnDate ? { returnDate } : {}),
    hotelCity: cities[1]!,
    checkIn: dates[0]!,
    checkOut,
    budgetEUR: Number((budget[1] ?? budget[2])!.replace(',', '.')),
    ...(travellers ? { travellers: Number(travellers[1]) } : {}),
  }
}

/** The answer after `book_trip`, built from what the tool returned. */
function answerFrom(result: Record<string, unknown>): string {
  if (typeof result.error === 'string') return `I could not book the trip: ${result.error}.`
  const itinerary = result.itinerary as { flight?: string; hotel?: string; total?: number; withinBudget?: boolean; note?: string } | undefined
  const booking = typeof result.bookingAgent === 'string' ? result.bookingAgent : 'the travel agent'
  if (!itinerary) return `${booking} did not return an itinerary.`
  const parts = [
    `${booking} found: flight ${itinerary.flight ?? 'none'}; hotel ${itinerary.hotel ?? 'none'}.`,
    itinerary.withinBudget
      ? `Total €${itinerary.total}, within your budget.`
      : `Total €${itinerary.total}: ${itinerary.note ?? 'not within your budget'}.`,
  ]
  return parts.join(' ')
}

const text = (llmText: string): LlmResponse => ({ content: { role: 'model', parts: [{ text: llmText }] } })

/**
 * A deterministic stand-in for the LLM: it reads the request with regular
 * expressions, calls `book_trip` once, then words the answer from the tool's
 * result. No network, no API key.
 */
export class RuleBasedModel extends BaseLlm {
  constructor(private readonly today: string = REQUEST_DATE) {
    super({ model: 'rule-based' })
  }

  async *generateContentAsync(llmRequest: LlmRequest): AsyncGenerator<LlmResponse, void> {
    const lastParts = llmRequest.contents.at(-1)?.parts ?? []
    const toolResponse = lastParts.find((p) => p.functionResponse?.name === 'book_trip')?.functionResponse
    if (toolResponse) {
      const response = (toolResponse.response ?? {}) as Record<string, unknown>
      yield text(answerFrom((response.result ?? response) as Record<string, unknown>))
      return
    }
    const request = [...llmRequest.contents]
      .reverse()
      .find((c) => c.role === 'user' && c.parts?.some((p) => p.text))
      ?.parts?.map((p) => p.text ?? '')
      .join(' ')
    const trip = request ? parseTripRequestText(request, this.today) : undefined
    if (!trip) {
      yield text('Please tell me the cities, the dates and the budget of your trip.')
      return
    }
    yield { content: { role: 'model', parts: [{ functionCall: { name: 'book_trip', args: { ...trip } } }] } }
  }

  async connect(): Promise<BaseLlmConnection> {
    throw new Error('the rule-based model has no live mode')
  }
}
