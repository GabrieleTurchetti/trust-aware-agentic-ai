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
 *   through only if it is signed over a nonce it issued. A request for one of
 *   the agent's delegated actions must also come with a delegation chain that
 *   authorizes it, and its amount is reserved under the chain's budgets
 *   (delegation.ts): confirmed when the task completes, released when it
 *   fails. Anything else is refused with a JSON-RPC error, and the agent
 *   never runs;
 * - a request of a task is a leaf of the task log (tasklog.ts): the server
 *   records it, signs a receipt of it and a response that commits to its
 *   answer, and records the client's receipts of its earlier responses. When
 *   the client closes the conversation, the server signs its root; it
 *   co-signs the root of the client's task tree once it has checked that its
 *   own root is in it (cosign.ts). These exchanges do not run the agent;
 * - the answer to a task request carries a new nonce for the caller's next
 *   request, under the extension URI (`task-response`);
 * - the verified request reaches the agent in the request metadata, under the
 *   extension URI, where {@link verifiedCaller} reads it: the caller, the
 *   task, and for a delegated action the action, its constraints, the
 *   principal, the arbiter of disputes and the reservation. The handler
 *   replaces whatever the client put there, so the agent cannot be fooled by
 *   it;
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
import {
  answerChallenge,
  NonceStore,
  parseSsiMessage,
  type SignedTaskRequest,
  type SsiMessage,
  type TaskRequestClaims,
  type TaskResponse,
  verifyTaskRequest,
} from '../challenge.js'
import type { ActionSchemas, Money } from '../constraints.js'
import { answerCosignRequest } from '../cosign.js'
import { authorizeDelegatedRequest, SpendingLedger, type SpendingReservation } from '../delegation.js'
import type { CheckResult } from '../events.js'
import { leafHash } from '../merkle.js'
import { newSalt, saltedHash, signReceipt, signRecord, signSubtreeRoot, TaskLog, verifyReceipt } from '../tasklog.js'
import { REASON, type StatusChecker } from '../verification.js'
import { actionRequestOf, answerPayload } from './parts.js'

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
  /** For a request of a task: the task, the exchange and the step. */
  taskId?: string
  seq?: number
  step?: string
  /** For a delegated action: the action and the request's constraints, checked against the chain. */
  action?: string
  constraints?: Record<string, unknown>
  /** The principal the chain acts for. */
  principal?: string
  /** Hashes of the delegations of the chain, root first. */
  delegations?: string[]
  /** The arbiter of disputes the chain names, when the agent declares the arbiters it accepts. */
  arbiter?: string
  /** The amount reserved under the chain's budgets: confirmed if the task completes, released if it fails. */
  reservation?: { id: string; amount: Money }
}

/** The request the SSI layer verified, if any. Pass the ADK `InvocationContext`. */
export function verifiedCaller(ctx: { a2aMetadata?: Record<string, unknown> }): VerifiedRequestMetadata | undefined {
  const entry = ctx.a2aMetadata?.[EXTENSION_URI] as Partial<VerifiedRequestMetadata> | undefined
  if (entry?.type !== 'verified-request' || typeof entry.caller !== 'string' || typeof entry.nonce !== 'string') return undefined
  return entry as VerifiedRequestMetadata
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
  check: 'signed request' | 'receipt' | 'delegation chain' | 'co-signature'
  /** The DID the message claims to come from. */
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
  /** What the agent requires from its callers, published in its card: its delegated actions are checked against a chain. */
  callerRequirements?: CallerRequirements
  /** The schema of each action the agent executes, published in its card: the rules of its delegations. */
  actions?: ActionSchemas
  /**
   * DIDs of the arbiters the agent accepts for disputes about its delegated
   * actions, published in its card. When given, a chain must name one of
   * them in the terms of its last delegation, among those its root lists.
   */
  acceptedArbiters?: string[]
  /** Reads the status bits of delegations; required for revocable delegations. */
  statusChecker?: StatusChecker
  /** What the agent spent under each delegation (default: in memory). */
  ledger?: SpendingLedger
  /** The agent's task log (default: in memory). */
  taskLog?: TaskLog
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
  /** The agent's task log. */
  taskLog: TaskLog
  /** What the agent spent under each delegation. */
  ledger: SpendingLedger
  close(): Promise<void>
}

/** A request the interceptor accepted. */
interface AcceptedRequest {
  caller: string
  claims: TaskRequestClaims
  /** The compact JWS of the request. */
  request: string
  /** The server's receipt of it, for a request of a task. */
  receipt?: string
  reservation?: SpendingReservation
}

type Interception = { reply: Message } | { params: MessageSendParams; accepted?: AcceptedRequest }

type StreamEvent = Message | Task | TaskStatusUpdateEvent | TaskArtifactUpdateEvent

interface InterceptorOptions extends Omit<ServeSsiAgentOptions, 'taskLog' | 'ledger' | 'nonces'> {
  nonces: NonceStore
  taskLog: TaskLog
  ledger: SpendingLedger
}

/** The state an answer leaves its task in: a message completes it. */
function finalState(answer: StreamEvent): string | undefined {
  if (answer.kind === 'message') return 'completed'
  if (answer.kind === 'task' || answer.kind === 'status-update') return answer.status.state
  return undefined
}

/** The SSI logic of the request handler, independent of the A2A method. */
class SsiInterceptor {
  constructor(private readonly options: InterceptorOptions) {}

  private get did(): string {
    return this.options.identifier.did
  }

  /** Refuses a request: a JSON-RPC error, after reporting the check. */
  private refuse(check: ServerCheck['check'], caller: string | undefined, result: CheckResult): never {
    this.options.onCheck?.({ check, ...(caller ? { caller } : {}), result })
    throw A2AError.invalidRequest(`ssi-trust: ${result.reason}`, { reason: result.reason, ...(result.details ? { details: result.details } : {}) })
  }

  private reply(params: MessageSendParams, text: string, message: SsiMessage): { reply: Message } {
    return {
      reply: {
        kind: 'message',
        role: 'agent',
        messageId: randomUUID(),
        ...(params.message.contextId ? { contextId: params.message.contextId } : {}),
        parts: [{ kind: 'text', text }],
        metadata: { [EXTENSION_URI]: message },
      },
    }
  }

  async intercept(params: MessageSendParams, context?: ServerCallContext): Promise<Interception> {
    const { actor, identifier, nonces, taskLog: log } = this.options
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
      return this.reply(params, 'SSI challenge answered: see the metadata of this message.', response)
    }
    if (message?.type === 'close') {
      await this.acceptReceipts(message.receipts, message.did, message.taskId)
      const entry = await signSubtreeRoot(actor, identifier, log, message.taskId, message.did)
      this.options.log?.(`conversation with ${message.did} closed: root ${entry.claims.root} of ${entry.claims.size} leaves signed`)
      return this.reply(params, 'Conversation closed: see the metadata of this message.', { type: 'subtree-root', did: this.did, leaf: entry.record })
    }
    if (message?.type === 'cosign-request') {
      const answer = await answerCosignRequest(actor, identifier, log, message)
      const ok = answer.type === 'cosignature'
      this.options.onCheck?.({
        check: 'co-signature',
        result: {
          ok,
          reason: ok ? REASON.cosigned : answer.reason,
          durationMs: 0,
          details: { taskId: message.taskId, root: message.root, size: message.size },
        },
      })
      this.options.log?.(ok ? `task root ${message.root} co-signed` : `co-signature of ${message.root} refused: ${answer.reason}`)
      return this.reply(params, ok ? 'Task root co-signed: see the metadata of this message.' : 'Co-signature refused.', answer)
    }

    const result = await verifyTaskRequest(actor, raw, {
      audience: this.did,
      nonces,
      messageId: params.message.messageId,
      content: params.message.parts,
      ...(params.message.contextId ? { contextId: params.message.contextId } : {}),
    })
    const claimed = result.caller ?? (typeof result.details?.caller === 'string' ? result.details.caller : undefined)
    if (!result.ok || !result.caller || !result.claims) this.refuse('signed request', claimed, result)
    this.options.onCheck?.({ check: 'signed request', caller: result.caller, result })
    const caller = result.caller
    const claims = result.claims
    const envelope = message as SignedTaskRequest
    const taskId = claims.taskId

    // The client's receipts of the server's earlier responses.
    if (envelope.receipts && envelope.receipts.length > 0) {
      if (!taskId) this.refuse('receipt', caller, { ok: false, reason: REASON.receiptInvalid, durationMs: 0, details: { message: 'receipts belong to a task' } })
      await this.acceptReceipts(envelope.receipts, caller, taskId)
    }

    // A delegated action: the chain must authorize it, and its amount is reserved.
    const action = actionRequestOf(params.message.parts)
    const requirements = this.options.callerRequirements
    const delegated = action !== undefined && (requirements?.delegatedActions ?? []).includes(action.action)
    let authorization: Awaited<ReturnType<typeof authorizeDelegatedRequest>> | undefined
    if (envelope.delegations && !action) {
      this.refuse('delegation chain', caller, { ok: false, reason: REASON.actionMissing, durationMs: 0 })
    }
    if (action && (delegated || envelope.delegations)) {
      if (!delegated) {
        this.refuse('delegation chain', caller, { ok: false, reason: REASON.actionUnknown, durationMs: 0, details: { action: action.action } })
      }
      authorization = await authorizeDelegatedRequest(
        actor,
        envelope.delegations,
        {
          signer: caller,
          audience: this.did,
          action: action.action,
          constraints: action.constraints,
          ...(taskId ? { taskId } : {}),
          ...(params.message.contextId ? { contextId: params.message.contextId } : {}),
          ...(claims.authorization ? { authorization: claims.authorization } : {}),
        },
        {
          schemas: this.options.actions ?? {},
          ledger: this.options.ledger,
          ...(this.options.statusChecker ? { statusChecker: this.options.statusChecker } : {}),
          ...(requirements ? { maxDepth: requirements.maxDelegationDepth } : {}),
          ...(this.options.acceptedArbiters ? { acceptedArbiters: this.options.acceptedArbiters } : {}),
        },
      )
      if (!authorization.ok) this.refuse('delegation chain', caller, authorization)
      this.options.onCheck?.({ check: 'delegation chain', caller, result: authorization })
    }

    // Accepted: a request of a task and the server's receipt of it are leaves of the conversation.
    let receipt: string | undefined
    if (taskId) {
      this.options.taskLog.record(envelope.request, { payload: params.message.parts, salt: envelope.salt })
      receipt = await signReceipt(actor, identifier, envelope.request)
      this.options.taskLog.record(receipt)
    }
    this.options.log?.(`task request from ${caller}: signature over my nonce verified${authorization ? `, chain for ${action!.action} verified` : ''}`)
    const reservation = authorization?.reservation
    const verified: VerifiedRequestMetadata = {
      type: 'verified-request',
      caller,
      nonce: claims.nonce,
      ...(taskId ? { taskId, seq: claims.seq!, step: claims.step! } : {}),
      ...(authorization && action
        ? {
            action: action.action,
            constraints: action.constraints,
            principal: authorization.principal!,
            delegations: authorization.chain!.map((link) => link.hash),
            ...(authorization.arbiter ? { arbiter: authorization.arbiter } : {}),
          }
        : {}),
      ...(reservation ? { reservation: { id: reservation.id, amount: reservation.amount } } : {}),
    }
    return {
      params: forwarded({ ...otherMetadata, [EXTENSION_URI]: verified }),
      accepted: { caller, claims, request: envelope.request, ...(receipt ? { receipt } : {}), ...(reservation ? { reservation } : {}) },
    }
  }

  /** Verifies the client's receipts of the server's responses, and records them. */
  private async acceptReceipts(receipts: string[], client: string, taskId: string): Promise<void> {
    const log = this.options.taskLog
    for (const receipt of receipts) {
      const check = await verifyReceipt(this.options.actor, receipt, {
        signer: client,
        audience: this.did,
        taskId,
        of: (hash) => {
          const message = log.get(taskId, hash)
          return message?.claims.kind === 'response' && message.claims.iss === this.did && message.claims.aud === client
        },
      })
      if (!check.ok) this.refuse('receipt', client, { ok: false, reason: REASON.receiptInvalid, durationMs: 0, details: { message: check.message ?? check.reason } })
      log.record(receipt)
    }
  }

  /** Confirms the reservation if the task completed, releases it otherwise. */
  settle(accepted: AcceptedRequest | undefined, state: string | undefined): void {
    if (!accepted?.reservation) return
    if (state === 'completed') this.options.ledger.confirm(accepted.reservation)
    else this.options.ledger.release(accepted.reservation)
  }

  /**
   * A copy of an answer with a new nonce for the caller's next request and,
   * for a request of a task, the server's receipt and its signed response.
   */
  async finish<T extends StreamEvent>(answer: T, accepted: AcceptedRequest, options: { sign: boolean }): Promise<T> {
    const { actor, identifier, nonces } = this.options
    const response: TaskResponse = { type: 'task-response', did: this.did, nonce: nonces.issue(accepted.caller) }
    const { taskId, seq, step } = accepted.claims
    if (taskId && accepted.receipt) {
      response.receipt = accepted.receipt
      if (options.sign && (answer.kind === 'message' || answer.kind === 'task')) {
        const salt = newSalt()
        const payload = answerPayload(answer as Message | Task)
        const signed = await signRecord(actor, identifier, {
          kind: 'response',
          aud: accepted.caller,
          taskId,
          seq: seq!,
          step: step!,
          payloadHash: saltedHash(payload, salt),
          inReplyTo: leafHash(accepted.request),
        })
        this.options.taskLog.record(signed, { payload, salt })
        response.response = signed
        response.salt = salt
      }
    }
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
    const { accepted } = intercepted
    let answer: Message | Task
    try {
      answer = await super.sendMessage(intercepted.params, context)
    } catch (e) {
      this.interceptor.settle(accepted, undefined)
      throw e
    }
    this.interceptor.settle(accepted, finalState(answer))
    return accepted ? this.interceptor.finish(answer, accepted, { sign: true }) : answer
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
    const { accepted } = intercepted
    if (!accepted) {
      yield* super.sendMessageStream(intercepted.params, context)
      return
    }
    // Hold each event until the next one arrives, so the last one can carry the next nonce.
    let previous: StreamEvent | undefined
    try {
      for await (const event of super.sendMessageStream(intercepted.params, context)) {
        if (previous) yield previous
        previous = event
      }
    } catch (e) {
      this.interceptor.settle(accepted, undefined)
      throw e
    }
    this.interceptor.settle(accepted, previous ? finalState(previous) : undefined)
    // A stream is not signed as one response: its last event carries the nonce and the receipt only.
    if (previous) yield await this.interceptor.finish(previous, accepted, { sign: false })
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
      ...(options.acceptedArbiters ? { acceptedArbiters: [...options.acceptedArbiters] } : {}),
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
    const taskLog = options.taskLog ?? new TaskLog()
    const ledger = options.ledger ?? new SpendingLedger()
    const interceptor = new SsiInterceptor({ ...options, nonces, taskLog, ledger })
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
      taskLog,
      ledger,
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
