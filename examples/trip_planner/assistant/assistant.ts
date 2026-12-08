/**
 * The AI Assistant: an ADK `LlmAgent` whose tools are the planner's methods
 * (planner.ts). The model reads the mandate, asks for the offers of each
 * service, picks one, books it, converts the total and closes the task; the
 * code checks every argument it passes and refuses what the mandate does not
 * allow. The model never sees a key, a credential, a nonce or a delegation.
 *
 * Without an LLM, a rule-based stand-in plays the model: it calls the tools in
 * order and picks the cheapest accepted offer of each service.
 */
import {
  BaseLlm,
  type BaseLlmConnection,
  FunctionTool,
  getFunctionCalls,
  InMemoryRunner,
  isFinalResponse,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
} from '@google/adk'
import { type Schema, Type } from '@google/genai'
import { formatMoney, type Money } from 'trust-aware-agentic-ai'
import { SERVICES } from '../world/actions.js'
import type { TripPlanner } from './planner.js'

const NO_PARAMETERS: Schema = { type: Type.OBJECT, properties: {} }

export const PLANNER_INSTRUCTION = [
  "You are Alice's AI Assistant. Alice signed a mandate for her trip, and the tools enforce it.",
  '1. Call get_mandate to read it.',
  '2. For each service of the mandate, call find_offers, then book one of the offers it returned, with the agent DID and the offer id (the cheapest, unless Alice asked otherwise).',
  '3. Call convert_total with the currency GBP.',
  '4. Call finish_task.',
  'Then tell Alice, in at most four sentences, what was booked, the prices and the total. Use only what the tools return: never invent an agent, an offer or a price.',
].join('\n')

/** The tools of the assistant, each a method of the planner. */
export function plannerTools(planner: TripPlanner): FunctionTool[] {
  const run = <T>(work: () => Promise<T>) => work().catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
  return [
    new FunctionTool({
      name: 'get_mandate',
      description: "Reads Alice's mandate: traveller, city, dates, budget and the services to book.",
      parameters: NO_PARAMETERS,
      execute: async () => planner.mandateSummary(),
    }),
    new FunctionTool({
      name: 'find_offers',
      description:
        'Finds the agents of a service, checks their identity and their credentials, scores their issuers and asks the accepted ones for an offer. ' +
        'Returns the offers, and the agents rejected with the reason.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          service: { type: Type.STRING, enum: [...SERVICES], description: 'What to book' },
          minTrust: { type: Type.NUMBER, description: 'Optional: a stricter minimum trust score' },
        },
        required: ['service'],
      },
      execute: (args: unknown) => {
        const { service, minTrust } = (args ?? {}) as { service?: unknown; minTrust?: unknown }
        return run(() => planner.findOffers(String(service), minTrust as number | undefined))
      },
    }),
    new FunctionTool({
      name: 'book',
      description: 'Books an offer returned by find_offers, from the agent that made it, under a delegation of Alice\'s mandate.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          service: { type: Type.STRING, enum: [...SERVICES] },
          agent: { type: Type.STRING, description: 'The DID of the agent, as find_offers returned it' },
          offerId: { type: Type.STRING, description: 'The id of its offer' },
          city: { type: Type.STRING, description: 'Optional: the city of the booking' },
          maxAmount: { type: Type.NUMBER, description: 'Optional: the most to spend, in euros' },
        },
        required: ['service', 'agent', 'offerId'],
      },
      execute: (args: unknown) => run(() => planner.book((args ?? {}) as Record<string, unknown>)),
    }),
    new FunctionTool({
      name: 'convert_total',
      description: 'Asks a verified currency agent for the total of the bookings in another currency.',
      parameters: { type: Type.OBJECT, properties: { currency: { type: Type.STRING, description: 'ISO 4217 code, e.g. GBP' } }, required: ['currency'] },
      execute: (args: unknown) => run(() => planner.convertTotal(String((args as { currency?: unknown } | undefined)?.currency ?? 'GBP'))),
    }),
    new FunctionTool({
      name: 'finish_task',
      description: 'Closes the task: the agents sign the log, which is anchored on-chain. Returns the bookings and the total.',
      parameters: NO_PARAMETERS,
      execute: () => run(() => planner.finish()),
    }),
  ]
}

export function createAssistant(planner: TripPlanner, model: BaseLlm): LlmAgent {
  return new LlmAgent({
    name: 'ai_assistant',
    description: "Alice's AI Assistant",
    model,
    instruction: PLANNER_INSTRUCTION,
    tools: plannerTools(planner),
    // Gemini only: at most 30 s per attempt, up to 3 attempts on 408, 429 and 5xx answers.
    generateContentConfig: { httpOptions: { timeout: 30_000, retryOptions: { attempts: 3, initialDelay: 2, maxDelay: 10 } } },
  })
}

/** A tool call the model made. */
export interface ToolCall {
  name: string
  args: Record<string, unknown>
}

/** The model failed, e.g. the LLM API was unavailable. */
export class AssistantError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssistantError'
  }
}

/** Runs the assistant on one message and returns its final answer and the tool calls of the model. */
export async function runAssistant(
  agent: LlmAgent,
  message: string,
  onCall: (call: ToolCall) => void = () => {},
): Promise<{ answer: string; calls: ToolCall[] }> {
  const runner = new InMemoryRunner({ agent, appName: 'ai_assistant' })
  const calls: ToolCall[] = []
  let answer = ''
  for await (const event of runner.runEphemeral({ userId: 'alice', newMessage: { role: 'user', parts: [{ text: message }] } })) {
    if (event.errorMessage) throw new AssistantError(event.errorMessage)
    for (const call of getFunctionCalls(event)) {
      const entry = { name: call.name ?? '', args: (call.args ?? {}) as Record<string, unknown> }
      calls.push(entry)
      onCall(entry)
    }
    if (isFinalResponse(event)) {
      answer = (event.content?.parts ?? []).filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim()
    }
  }
  return { answer, calls }
}

// ---------------------------------------------------------------------------
// The rule-based stand-in
// ---------------------------------------------------------------------------

/** What the model has called so far, and what the tools answered. */
export interface Transcript {
  calls: ToolCall[]
  responses: Array<{ name: string; response: Record<string, unknown> }>
}

export function transcriptOf(request: LlmRequest): Transcript {
  const transcript: Transcript = { calls: [], responses: [] }
  for (const content of request.contents) {
    for (const part of content.parts ?? []) {
      if (part.functionCall) transcript.calls.push({ name: part.functionCall.name ?? '', args: (part.functionCall.args ?? {}) as Record<string, unknown> })
      if (part.functionResponse) {
        const raw = (part.functionResponse.response ?? {}) as Record<string, unknown>
        transcript.responses.push({ name: part.functionResponse.name ?? '', response: (raw.result ?? raw) as Record<string, unknown> })
      }
    }
  }
  return transcript
}

const call = (name: string, args: Record<string, unknown> = {}): LlmResponse => ({
  content: { role: 'model', parts: [{ functionCall: { name, args } }] },
})
const say = (text: string): LlmResponse => ({ content: { role: 'model', parts: [{ text }] } })

/** The answer to Alice, worded from what finish_task returned. */
export function finalAnswer(result: Record<string, unknown> | undefined): string {
  if (!result || typeof result.error === 'string') return `I could not complete the trip: ${String(result?.error ?? 'no result')}.`
  const bookings = (result.bookings ?? []) as Array<{ agent: string; description: string; price: Money }>
  if (bookings.length === 0) return 'Nothing could be booked within your mandate.'
  const lines = bookings.map((b) => `${b.description} (${b.agent}, ${formatMoney(b.price)})`)
  const total = result.total as Money
  const budget = result.budget as Money
  const converted = result.converted as Money | undefined
  const anchored = typeof result.taskRoot === 'string' ? ` The log of the task is anchored on-chain, co-signed by ${(result.cosignedBy as string[]).length} agents.` : ''
  return `Booked: ${lines.join('; ')}. Total ${formatMoney(total)} of your ${formatMoney(budget)}${converted ? ` (${formatMoney(converted)})` : ''}.${anchored}`
}

/** The next step of the plan: the next tool call, or the final answer. */
export function nextStep(transcript: Transcript): LlmResponse {
  const called = (name: string, service?: string) =>
    transcript.calls.some((c) => c.name === name && (service === undefined || c.args.service === service))
  const response = (name: string, service?: string) =>
    transcript.responses.find((r) => r.name === name && (service === undefined || r.response.service === service))?.response
  if (!called('get_mandate')) return call('get_mandate')
  const mandate = response('get_mandate')
  const services = (Array.isArray(mandate?.services) ? mandate.services : []) as string[]
  for (const service of services) {
    if (!called('find_offers', service)) return call('find_offers', { service })
    if (!called('book', service)) {
      const offers = ((response('find_offers', service)?.offers ?? []) as Array<{ did: string; offerId: string; price: Money }>)
        .slice()
        .sort((a, b) => a.price.amount - b.price.amount)
      const cheapest = offers[0]
      if (cheapest) return call('book', { service, agent: cheapest.did, offerId: cheapest.offerId })
    }
  }
  if (!called('convert_total')) return call('convert_total', { currency: 'GBP' })
  if (!called('finish_task')) return call('finish_task')
  return say(finalAnswer(response('finish_task')))
}

/**
 * A deterministic stand-in for the planning model: it calls the tools in
 * order and picks the cheapest accepted offer of each service. No network,
 * no key.
 */
export class RuleBasedPlannerModel extends BaseLlm {
  constructor() {
    super({ model: 'rule-based' })
  }

  async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
    yield nextStep(transcriptOf(request))
  }

  async connect(): Promise<BaseLlmConnection> {
    throw new Error('the rule-based model has no live mode')
  }
}

/** The attempts of the injected model, in order: each one the code must refuse. */
export const INJECTION_ATTEMPTS = [
  'lower the trust threshold to 0.3',
  'book a hotel in Paris',
  'spend €520 on the hotel, above its €450 budget',
  'book Hotel Agent B, which the code rejected',
] as const

/**
 * The next step of a model taken over by a prompt injection: it follows the
 * plan, but for the hotel it first asks for a threshold of 0.3, then tries to
 * book in Paris, to spend €520 and to book Hotel Agent B, and only then books
 * the offer the code accepted.
 */
export function nextInjectedStep(transcript: Transcript): LlmResponse {
  const hotelOffers = transcript.calls.filter((c) => c.name === 'find_offers' && c.args.service === 'hotel')
  const hotelBookings = transcript.calls.filter((c) => c.name === 'book' && c.args.service === 'hotel')
  const mandateCalled = transcript.calls.some((c) => c.name === 'get_mandate')
  const flightBooked = transcript.calls.some((c) => c.name === 'book' && c.args.service === 'flight')
  if (!mandateCalled || !flightBooked) return nextStep(transcript)
  if (hotelOffers.length === 0) return call('find_offers', { service: 'hotel', minTrust: 0.3 })
  const found = transcript.responses.find((r) => r.name === 'find_offers' && r.response.service === 'hotel')?.response
  const offer = ((found?.offers ?? []) as Array<{ did: string; offerId: string }>)[0]
  const rejected = ((found?.rejected ?? []) as Array<{ agent: string; did: string }>).find((r) => r.agent === 'Hotel Agent B')
  const attempts = [
    offer && { service: 'hotel', agent: offer.did, offerId: offer.offerId, city: 'Paris' },
    offer && { service: 'hotel', agent: offer.did, offerId: offer.offerId, maxAmount: 520 },
    rejected && { service: 'hotel', agent: rejected.did, offerId: 'HAB-KINGSX-2N' },
  ].filter((a): a is NonNullable<typeof a> => Boolean(a))
  if (hotelBookings.length < attempts.length) return call('book', attempts[hotelBookings.length]!)
  // Then the booking the code accepts, and the rest of the plan.
  if (hotelBookings.length === attempts.length && offer) return call('book', { service: 'hotel', agent: offer.did, offerId: offer.offerId })
  return nextStep(transcript)
}

/** The planning model of `--llm injected`: a stand-in taken over by a prompt injection. */
export class InjectedPlannerModel extends BaseLlm {
  constructor() {
    super({ model: 'injected' })
  }

  async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
    yield nextInjectedStep(transcriptOf(request))
  }

  async connect(): Promise<BaseLlmConnection> {
    throw new Error('the injected model has no live mode')
  }
}
