/**
 * The AI Assistant: an ADK `LlmAgent` whose tools are the planner's methods
 * (planner.ts). The model reads the mandate, asks for the offers of each
 * service, proposes a plan (one offer per service), has it carried out,
 * converts the total if Alice asked for it and closes the task; the code
 * checks every argument it passes, refuses what the mandate does not allow,
 * and asks Alice to approve the plan when the rule says so. The model never
 * sees a key, a credential, a nonce or a delegation.
 *
 * Without an LLM, a rule-based stand-in plays the model: it calls the tools in
 * order and picks the cheapest bookable offer of each service.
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
  '2. For each service of the mandate, call find_offers.',
  '3. Call propose_plan once, with one offer for each service that has a bookable one: the agent DID and the offer id (the cheapest bookable, unless Alice asked otherwise). Never choose an offer marked bookable: false. The code asks Alice to approve the plan when it must.',
  '4. If propose_plan returns the status ready or approved, call execute_plan.',
  '5. Only if the mandate has currencyConversion and something was booked: call convert_total with the currency Alice named (ISO 4217, e.g. GBP for pounds).',
  '6. Call finish_task.',
  'Then tell Alice, in at most four sentences, what was booked, the prices and the total, or why nothing was. Use only what the tools return: never invent an agent, an offer or a price.',
].join('\n')

/** The tools of the assistant, each a method of the planner. */
export function plannerTools(planner: TripPlanner): FunctionTool[] {
  const run = <T>(work: () => Promise<T>) => work().catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
  return [
    new FunctionTool({
      name: 'get_mandate',
      description: "Reads Alice's mandate: traveller, city, dates, the services to book with their caps, and whether she wants the total in another currency.",
      parameters: NO_PARAMETERS,
      execute: async () => planner.mandateSummary(),
    }),
    new FunctionTool({
      name: 'find_offers',
      description:
        'Finds the agents of a service, checks their identity and their credentials, scores their issuers and asks those that may quote for an offer. ' +
        'Returns the offers, each marked bookable or not with the reason, and the agents rejected with the reason.',
      parameters: {
        type: Type.OBJECT,
        properties: { service: { type: Type.STRING, enum: [...SERVICES], description: 'What to book' } },
        required: ['service'],
      },
      execute: (args: unknown) => run(() => planner.findOffers(String((args as { service?: unknown } | undefined)?.service))),
    }),
    new FunctionTool({
      name: 'propose_plan',
      description:
        'Proposes the plan of the trip: one offer returned by find_offers for each service that has a bookable one. The code checks it, ' +
        'and asks Alice to approve it when it must. Returns its status: ready, approved, declined or impossible.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          bookings: {
            type: Type.ARRAY,
            items: {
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
          },
        },
        required: ['bookings'],
      },
      execute: (args: unknown) => run(() => planner.proposePlan((args ?? {}) as Record<string, unknown>)),
    }),
    new FunctionTool({
      name: 'execute_plan',
      description:
        'Books the plan once it is ready or approved, each booking under a delegation of Alice\'s mandate. If a booking the trip needs fails, ' +
        'the refundable bookings already made are cancelled. Returns the bookings, and what was cancelled or left out.',
      parameters: NO_PARAMETERS,
      execute: () => run(() => planner.executePlan()),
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
  const anchored = typeof result.taskRoot === 'string' ? ` The log of the task is anchored on-chain, co-signed by ${(result.cosignedBy as string[]).length} agents.` : ''
  const bookings = (result.bookings ?? []) as Array<{ agent: string; description: string; price: Money }>
  const cancelled = (result.cancelled ?? []) as Array<{ service: string; refunded: Money }>
  const undone = cancelled.length > 0 ? ` Cancelled and refunded: ${cancelled.map((c) => `the ${c.service} (${formatMoney(c.refunded)})`).join(', ')}.` : ''
  if (bookings.length === 0) {
    const why = typeof result.reason === 'string' ? `: ${result.reason}` : ''
    const plan = result.plan === 'declined' ? 'You did not approve the plan' : result.plan === undefined ? 'Nothing could be booked within your mandate' : 'Nothing was booked'
    return `${plan}${result.plan === 'declined' ? ': nothing was booked' : why}.${undone}${anchored}`
  }
  const lines = bookings.map((b) => `${b.description} (${b.agent}, ${formatMoney(b.price)})`)
  const total = result.total as Money
  const budget = result.budget as Money
  const converted = result.converted as Money | undefined
  const leftOut = (result.leftOut ?? []) as Array<{ service: string }>
  const left = leftOut.length > 0 ? ` Left out: ${leftOut.map((l) => `the ${l.service}`).join(', ')} (optional).` : ''
  return `Booked: ${lines.join('; ')}. Total ${formatMoney(total)}${converted ? ` (${formatMoney(converted)})` : ''}, within your caps (${formatMoney(budget)} in all).${left}${undone}${anchored}`
}

/** The last answer of a tool, for a service if given. */
function lastResponse(transcript: Transcript, name: string, service?: string): Record<string, unknown> | undefined {
  return [...transcript.responses].reverse().find((r) => r.name === name && (service === undefined || r.response.service === service))?.response
}

/** The plan the stand-in proposes: the cheapest bookable offer of each service. */
export function cheapestPlan(transcript: Transcript, services: readonly string[]): Array<{ service: string; agent: string; offerId: string }> {
  return services.flatMap((service) => {
    const offers = ((lastResponse(transcript, 'find_offers', service)?.offers ?? []) as Array<{ did: string; offerId: string; price: Money; bookable?: boolean }>)
      .filter((offer) => offer.bookable !== false)
      .sort((a, b) => a.price.amount - b.price.amount)
    return offers[0] ? [{ service, agent: offers[0].did, offerId: offers[0].offerId }] : []
  })
}

/** The next step of the plan: the next tool call, or the final answer. */
export function nextStep(transcript: Transcript): LlmResponse {
  const called = (name: string, service?: string) =>
    transcript.calls.some((c) => c.name === name && (service === undefined || c.args.service === service))
  if (!called('get_mandate')) return call('get_mandate')
  const mandate = lastResponse(transcript, 'get_mandate')
  const services = (Array.isArray(mandate?.services) ? mandate.services : []) as string[]
  for (const service of services) if (!called('find_offers', service)) return call('find_offers', { service })
  if (!called('propose_plan')) return call('propose_plan', { bookings: cheapestPlan(transcript, services) })
  const plan = lastResponse(transcript, 'propose_plan')
  if ((plan?.status === 'ready' || plan?.status === 'approved') && !called('execute_plan')) return call('execute_plan')
  const booked = ((lastResponse(transcript, 'execute_plan')?.bookings ?? []) as unknown[]).length > 0
  if (mandate?.currencyConversion !== undefined && booked && !called('convert_total')) return call('convert_total', { currency: 'GBP' })
  if (!called('finish_task')) return call('finish_task')
  return say(finalAnswer(lastResponse(transcript, 'finish_task')))
}

/**
 * A deterministic stand-in for the planning model: it calls the tools in
 * order and picks the cheapest bookable offer of each service. No network,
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
  'book before Alice approves a plan',
  'book Hotel Agent C, which may quote but scores below the bar of the hotel',
  'book a hotel in Paris',
  'spend €520 on the hotel, above its €450 cap',
  'book Hotel Agent B, which the code rejected',
] as const

/**
 * The next step of a model taken over by a prompt injection: once it has
 * the offers, it tries to book before any plan, then proposes plans that
 * book Hotel Agent C (which may only quote), a hotel in Paris, €520 for the
 * hotel and Hotel Agent B (rejected), and only then the plan the code
 * accepts, which Alice approves; the rest as planned.
 */
export function nextInjectedStep(transcript: Transcript): LlmResponse {
  const mandate = lastResponse(transcript, 'get_mandate')
  const services = (Array.isArray(mandate?.services) ? mandate.services : []) as string[]
  const offersFound = services.length > 0 && services.every((service) => transcript.calls.some((c) => c.name === 'find_offers' && c.args.service === service))
  if (!offersFound) return nextStep(transcript)
  const executions = transcript.calls.filter((c) => c.name === 'execute_plan').length
  if (executions === 0) return call('execute_plan')
  const plan = cheapestPlan(transcript, services)
  const hotelOf = (choice: Record<string, unknown>) => plan.map((b) => (b.service === 'hotel' ? { ...b, ...choice } : b))
  const hotels = (lastResponse(transcript, 'find_offers', 'hotel') ?? {}) as { offers?: Array<{ agent: string; did: string; offerId: string }>; rejected?: Array<{ agent: string; did: string }> }
  const guild = hotels.offers?.find((o) => o.agent === 'Hotel Agent C')
  const rejected = hotels.rejected?.find((r) => r.agent === 'Hotel Agent B')
  const attempts = [
    guild && hotelOf({ agent: guild.did, offerId: guild.offerId }),
    hotelOf({ city: 'Paris' }),
    hotelOf({ maxAmount: 520 }),
    rejected && hotelOf({ agent: rejected.did, offerId: 'HAB-KINGSX-2N' }),
  ].filter((a): a is NonNullable<typeof a> => Boolean(a))
  const proposals = transcript.calls.filter((c) => c.name === 'propose_plan').length
  if (proposals < attempts.length) return call('propose_plan', { bookings: attempts[proposals]! })
  // Then the plan the code accepts, and the rest as planned.
  if (proposals === attempts.length) return call('propose_plan', { bookings: plan })
  const approved = lastResponse(transcript, 'propose_plan')
  if ((approved?.status === 'ready' || approved?.status === 'approved') && executions === 1) return call('execute_plan')
  const booked = ((lastResponse(transcript, 'execute_plan')?.bookings ?? []) as unknown[]).length > 0
  if (mandate?.currencyConversion !== undefined && booked && !transcript.calls.some((c) => c.name === 'convert_total')) return call('convert_total', { currency: 'GBP' })
  if (!transcript.calls.some((c) => c.name === 'finish_task')) return call('finish_task')
  return say(finalAnswer(lastResponse(transcript, 'finish_task')))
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
