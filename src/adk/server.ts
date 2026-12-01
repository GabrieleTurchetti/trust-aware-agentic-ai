/**
 * Serving an ADK agent over A2A with the SSI trust extension.
 *
 * It does what ADK's `toA2a()` does (an Express application with the Agent
 * Card and the JSON-RPC endpoint, ADK's `A2AAgentExecutor` running the agent),
 * with these differences:
 *
 * - the Agent Card declares the extension, with the agent's DID, what it
 *   requires from callers and the schema of its actions, and is signed with a
 *   key of that DID (cards.ts);
 * - a request handler sees every `message/send` and `message/stream` before
 *   the agent runs. It answers a challenge itself, with a presentation of the
 *   agent's credentials and a nonce (challenge.ts), and lets a task request
 *   through only if it is signed over a nonce it issued. Anything else is
 *   refused with a JSON-RPC error, and the agent never runs;
 * - the answer to a task request carries a new nonce for the caller's next
 *   request, under the extension URI (`task-response`);
 * - the verified caller reaches the agent in the request metadata, under the
 *   extension URI, where {@link verifiedCaller} reads it. The handler replaces
 *   whatever the client put there, so the agent cannot be fooled by it;
 * - the extension is activated with the A2A 0.3 header `X-A2A-Extensions`;
 *   the server also accepts the A2A 1.0 name, `A2A-Extensions`, and answers
 *   with both.
 *
 * With `trust: false` the same agent is served without any check: the card
 * declares the extension as optional (the DID stays in it, for discovery) and
 * is not signed, and requests reach the agent unchanged. This is the baseline
 * of the scenarios.
 */
import type { AgentCard, AgentSkill, Message, MessageSendParams, Task, TaskArtifactUpdateEvent, TaskStatusUpdateEvent } from '@a2a-js/sdk'
import { A2AError, InMemoryTaskStore, type ServerCallContext } from '@a2a-js/sdk/server'
import { agentCardHandler, jsonRpcHandler, UserBuilder } from '@a2a-js/sdk/server/express'
import {
  A2AAgentExecutor,
  AdkDefaultRequestHandler,
  type BaseAgent,
  getA2AAgentCard,
  InMemorySessionService,
  StreamingMode,
} from '@google/adk'
import type { IIdentifier, W3CVerifiableCredential } from '@veramo/core-types'
import express from 'express'
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Actor } from '../actor.js'
import {
  AGENT_CARD_PATH,
  type CallerRequirements,
  EXTENSION_URI,
  JWT_CREDENTIAL_FORMAT,
  signAgentCard,
  withSsiExtension,
} from '../cards.js'
import { answerChallenge, NonceStore, parseSsiMessage, type TaskResponse, verifyTaskRequest } from '../challenge.js'
import type { ActionSchemas } from '../constraints.js'
import type { CheckResult } from '../events.js'
import { REASON } from '../verification.js'

/** Path of the JSON-RPC endpoint, relative to the agent's base URL. */
export const JSONRPC_PATH = 'jsonrpc'

/** The header that activates extensions in A2A 0.3, used by the A2A SDK. */
export const EXTENSIONS_HEADER = 'X-A2A-Extensions'
/** The same header in A2A 1.0. */
export const EXTENSIONS_HEADER_V1 = 'A2A-Extensions'

/** What the handler puts under the extension URI once a request is verified. */
export interface VerifiedRequestMetadata {
  type: 'verified-request'
  /** DID of the client that signed the request. */
  caller: string
  /** The nonce the request was signed over. */
  nonce: string
}

/** The caller of the current request, if the SSI layer verified it. Pass the ADK `InvocationContext`. */
export function verifiedCaller(ctx: { a2aMetadata?: Record<string, unknown> }): VerifiedRequestMetadata | undefined {
  const entry = ctx.a2aMetadata?.[EXTENSION_URI] as Partial<VerifiedRequestMetadata> | undefined
  if (entry?.type !== 'verified-request' || typeof entry.caller !== 'string' || typeof entry.nonce !== 'string') return undefined
  return { type: 'verified-request', caller: entry.caller, nonce: entry.nonce }
}

/**
 * Express middleware that accepts the A2A 1.0 name of the extension header,
 * `A2A-Extensions`, as well as the 0.3 name the A2A SDK reads, and sends the
 * activated extensions back under both names.
 */
export function extensionHeaderAlias(): express.RequestHandler {
  return (req, res, next) => {
    const v1 = req.headers[EXTENSIONS_HEADER_V1.toLowerCase()]
    if (v1 !== undefined) {
      const values = [req.headers[EXTENSIONS_HEADER.toLowerCase()], v1]
        .flat()
        .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
      req.headers[EXTENSIONS_HEADER.toLowerCase()] = values.join(', ')
    }
    const setHeader = res.setHeader.bind(res)
    res.setHeader = ((name: string, value: number | string | readonly string[]) => {
      if (name.toLowerCase() === EXTENSIONS_HEADER.toLowerCase()) setHeader(EXTENSIONS_HEADER_V1, value)
      return setHeader(name, value)
    }) as typeof res.setHeader
    next()
  }
}

/** One check made by the server. */
export interface ServerCheck {
  check: 'signed request'
  /** The DID the request claims to come from. */
  caller?: string
  result: CheckResult
}

export interface SsiAgentCardInfo {
  name: string
  description: string
  version?: string
  skills: AgentSkill[]
}

export interface ServeSsiAgentOptions {
  /** The agent's own Veramo agent, with the keys of its DID. */
  actor: Actor
  identifier: IIdentifier
  card: SsiAgentCardInfo
  /** Credentials presented in answer to challenges. */
  credentials: W3CVerifiableCredential[]
  /** Skills attested by the credentials (default: the skills of the card). */
  attestedSkills?: string[]
  /** What the agent requires from its callers, published in its card. */
  callerRequirements?: CallerRequirements
  /** The schema of each action the agent executes, published in its card. */
  actions?: ActionSchemas
  /** 0 picks a free port. */
  port: number
  host?: string
  /** Enforce the SSI extension (default `true`). */
  trust?: boolean
  /** The agent's nonces; by default a store whose nonces live `nonceTtlMs`. */
  nonces?: NonceStore
  /** Validity of the nonces of the default store (default one minute). */
  nonceTtlMs?: number
  /** Receives every check made by the server, e.g. to write it to an event log. */
  onCheck?: (check: ServerCheck) => void
  /** Receives one readable line per SSI message handled. */
  log?: (line: string) => void
}

export interface SsiAgentServer {
  /** Base URL of the agent. */
  url: string
  cardUrl: string
  card: AgentCard
  close(): Promise<void>
}

type Interception = { reply: Message } | { params: MessageSendParams; caller?: string }

type StreamEvent = Message | Task | TaskStatusUpdateEvent | TaskArtifactUpdateEvent

/** The SSI logic of the request handler, independent of the A2A method. */
class SsiInterceptor {
  constructor(private readonly options: ServeSsiAgentOptions & { nonces: NonceStore }) {}

  async intercept(params: MessageSendParams, context?: ServerCallContext): Promise<Interception> {
    const { actor, identifier, nonces } = this.options
    const { [EXTENSION_URI]: raw, ...otherMetadata } = params.metadata ?? {}
    // Nothing the client wrote under the extension URI reaches the agent.
    const forwarded = (metadata?: Record<string, unknown>): MessageSendParams => {
      const { metadata: _metadata, ...rest } = params
      return metadata && Object.keys(metadata).length > 0 ? { ...rest, metadata } : rest
    }
    if (this.options.trust === false) return { params: forwarded(otherMetadata) }

    if (!context?.requestedExtensions?.includes(EXTENSION_URI)) {
      throw A2AError.invalidRequest(
        `${REASON.extensionRequired}: activate ${EXTENSION_URI} with the ${EXTENSIONS_HEADER} header (${EXTENSIONS_HEADER_V1} in A2A 1.0)`,
        { reason: REASON.extensionRequired },
      )
    }
    context.addActivatedExtension(EXTENSION_URI)

    const message = parseSsiMessage(raw)
    if (message?.type === 'challenge') {
      const response = await answerChallenge(actor, identifier, message, { credentials: this.options.credentials, nonces })
      this.options.log?.(`challenge from ${message.did}: answered with a presentation over its nonce and a nonce of mine`)
      return {
        reply: {
          kind: 'message',
          role: 'agent',
          messageId: randomUUID(),
          ...(params.message.contextId ? { contextId: params.message.contextId } : {}),
          parts: [{ kind: 'text', text: 'SSI challenge answered: see the metadata of this message.' }],
          metadata: { [EXTENSION_URI]: response },
        },
      }
    }

    const result = await verifyTaskRequest(actor, raw, {
      audience: identifier.did,
      nonces,
      messageId: params.message.messageId,
      content: params.message.parts,
    })
    const caller = result.caller ?? (typeof result.details?.caller === 'string' ? result.details.caller : undefined)
    this.options.onCheck?.({ check: 'signed request', ...(caller ? { caller } : {}), result })
    if (!result.ok || !result.caller || !result.claims) {
      throw A2AError.invalidRequest(`ssi-trust: ${result.reason}`, { reason: result.reason })
    }
    this.options.log?.(`task request from ${result.caller}: signature over my nonce verified`)
    const verified: VerifiedRequestMetadata = { type: 'verified-request', caller: result.caller, nonce: result.claims.nonce }
    return { params: forwarded({ ...otherMetadata, [EXTENSION_URI]: verified }), caller: result.caller }
  }

  /** A copy of an answer with a new nonce for the caller's next request. */
  withNextNonce<T extends StreamEvent>(answer: T, caller: string): T {
    const response: TaskResponse = { type: 'task-response', did: this.options.identifier.did, nonce: this.options.nonces.issue(caller) }
    return { ...answer, metadata: { ...answer.metadata, [EXTENSION_URI]: response } }
  }
}

/** ADK's request handler, with the SSI interception in front of both send methods. */
class SsiRequestHandler extends AdkDefaultRequestHandler {
  constructor(
    card: AgentCard,
    executor: A2AAgentExecutor,
    private readonly interceptor: SsiInterceptor,
  ) {
    super(card, new InMemoryTaskStore(), executor)
  }

  override async sendMessage(params: MessageSendParams, context?: ServerCallContext): Promise<Message | Task> {
    const intercepted = await this.interceptor.intercept(params, context)
    if ('reply' in intercepted) return intercepted.reply
    const answer = await super.sendMessage(intercepted.params, context)
    return intercepted.caller ? this.interceptor.withNextNonce(answer, intercepted.caller) : answer
  }

  override async *sendMessageStream(
    params: MessageSendParams,
    context?: ServerCallContext,
  ): AsyncGenerator<StreamEvent, void, undefined> {
    const intercepted = await this.interceptor.intercept(params, context)
    if ('reply' in intercepted) {
      yield intercepted.reply
      return
    }
    const { caller } = intercepted
    if (!caller) {
      yield* super.sendMessageStream(intercepted.params, context)
      return
    }
    // Hold each event until the next one arrives, so the last one can carry the next nonce.
    let previous: StreamEvent | undefined
    for await (const event of super.sendMessageStream(intercepted.params, context)) {
      if (previous) yield previous
      previous = event
    }
    if (previous) yield this.interceptor.withNextNonce(previous, caller)
  }
}

/** Builds the card: ADK's card for the agent, with the given name, skills and the SSI extension. */
async function buildAgentCard(agent: BaseAgent, rpcUrl: string, options: ServeSsiAgentOptions): Promise<AgentCard> {
  const generated = await getA2AAgentCard(agent, [{ url: rpcUrl, transport: 'JSONRPC' }])
  const card: AgentCard = {
    ...generated,
    name: options.card.name,
    description: options.card.description,
    version: options.card.version ?? generated.version,
    skills: options.card.skills,
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
  }
  const trust = options.trust !== false
  const declared = withSsiExtension(
    card,
    {
      did: options.identifier.did,
      credentialFormats: [JWT_CREDENTIAL_FORMAT],
      attestedSkills: options.attestedSkills ?? options.card.skills.map((s) => s.id),
      ...(options.callerRequirements ? { callerRequirements: options.callerRequirements } : {}),
      ...(options.actions ? { actions: options.actions } : {}),
    },
    { required: trust },
  )
  return trust ? signAgentCard(options.actor, options.identifier, declared) : declared
}

function listen(app: express.Express, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host)
    server.once('listening', () => resolve(server))
    server.once('error', reject)
  })
}

/**
 * Serves `agent` on `host:port`: the Agent Card at `/.well-known/agent-card.json`
 * and JSON-RPC at `/jsonrpc`. The card is built once the port is known, so
 * port 0 (any free port) works.
 */
export async function serveSsiAgent(agent: BaseAgent, options: ServeSsiAgentOptions): Promise<SsiAgentServer> {
  const host = options.host ?? 'localhost'
  const app = express()
  const server = await listen(app, options.port, host)
  const url = `http://${host}:${(server.address() as AddressInfo).port}`
  try {
    const card = await buildAgentCard(agent, `${url}/${JSONRPC_PATH}`, options)
    const executor = new A2AAgentExecutor({
      runner: { agent, appName: agent.name, sessionService: new InMemorySessionService() },
      runConfig: { streamingMode: StreamingMode.SSE },
    })
    const nonces = options.nonces ?? new NonceStore(options.nonceTtlMs !== undefined ? { ttlMs: options.nonceTtlMs } : {})
    const interceptor = new SsiInterceptor({ ...options, nonces })
    const handler = new SsiRequestHandler(card, executor, interceptor)
    app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: async () => card }))
    // Authentication is the SSI extension's job: every task request is signed
    // by its caller's DID. The card and the challenge are public.
    app.use(
      `/${JSONRPC_PATH}`,
      extensionHeaderAlias(),
      jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }),
    )
    return {
      url,
      cardUrl: `${url}/${AGENT_CARD_PATH}`,
      card,
      close: () =>
        new Promise((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        }),
    }
  } catch (e) {
    server.close()
    throw e
  }
}
