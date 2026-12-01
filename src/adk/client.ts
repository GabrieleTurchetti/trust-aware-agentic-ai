/**
 * Calling A2A agents with the SSI trust extension, from an ADK agent.
 *
 * {@link SsiClient.verifyAgent} starts from a DID, typically found in a
 * discovery index, which keeps nothing else:
 *
 * 1. it resolves the DID on-chain, fetches the Agent Card listed in its DID
 *    document and verifies it: signature with the DID's current key, two-way
 *    binding, extension params, requested skill (cards.ts);
 * 2. it sends a challenge over A2A (`message/send`, extension activated with
 *    the `X-A2A-Extensions` header) and verifies the presentation in the
 *    answer: nonce, credentials, status bits, skill, trust in the issuer
 *    (challenge.ts). The answer also carries the server's nonce.
 *
 * {@link SsiClient.send} then sends a task request signed over the server's
 * latest nonce, and keeps the new nonce that comes with the answer, so the
 * next request needs no new challenge. A request of a task is a leaf of the
 * task log: the client checks the server's signed response and receipt,
 * signs its own receipt of the response, and records them all in its task
 * log. {@link SsiClient.closeConversation} gets the server's signed root of
 * the conversation and checks it against the client's own copy;
 * {@link SsiClient.cosignTransport} carries the co-sign requests (cosign.ts).
 * {@link SsiClient.remoteAgent} returns an ADK `RemoteA2AAgent` that sends one
 * signed request instead.
 *
 * With `trust: false` nothing is verified: the client still resolves the DID
 * to find the card, but does not check it, and the requests are plain A2A.
 */
import type { AgentCard, Message, MessageSendParams, Part, Task } from '@a2a-js/sdk'
import {
  type AfterArgs,
  type BeforeArgs,
  type CallInterceptor,
  type Client,
  ClientFactory,
  ClientFactoryOptions,
  ServiceParameters,
  withA2AExtensions,
} from '@a2a-js/sdk/client'
import { InMemoryRunner, RemoteA2AAgent } from '@google/adk'
import type { IIdentifier } from '@veramo/core-types'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { Actor } from '../actor.js'
import { agentCardServices, EXTENSION_URI, fetchAgentCard, resolveAndVerifyAgentCard } from '../cards.js'
import {
  createChallenge,
  DEFAULT_NONCE_TTL_MS,
  parseSsiMessage,
  type SsiMessage,
  signTaskRequest,
  type TaskResponseVerification,
  verifyChallengeResponse,
  verifyTaskResponse,
} from '../challenge.js'
import type { CosignTransport } from '../cosign.js'
import type { CheckResult } from '../events.js'
import { resolveDidDocument } from '../identity.js'
import { conversationTree, signReceipt, type SubtreeRootCheck, TaskLog, verifySubtreeRoot } from '../tasklog.js'
import { REASON, type StatusChecker, type TrustEvaluator } from '../verification.js'
import { answerPayload } from './parts.js'

/** Adds the SSI extension to the `X-A2A-Extensions` header of every call. */
class SsiExtensionInterceptor implements CallInterceptor {
  async before(args: BeforeArgs): Promise<void> {
    args.options = {
      ...args.options,
      serviceParameters: ServiceParameters.createFrom(args.options?.serviceParameters, withA2AExtensions(EXTENSION_URI)),
    }
  }

  async after(_args: AfterArgs): Promise<void> {}
}

/** An A2A client factory whose clients activate the SSI extension. */
export function ssiClientFactory(): ClientFactory {
  return new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      clientConfig: { interceptors: [new SsiExtensionInterceptor()] },
    }),
  )
}

/** A candidate agent: a DID from a discovery index, and optionally a display name. */
export interface AgentCandidate {
  did: string
  name?: string
  /**
   * Where its card is; only used with `trust: false`. By default the card is
   * found through the `AgentCard` service of the DID document.
   */
  cardUrl?: string
}

/** What the client requires from an agent. */
export interface AgentPolicy {
  skill: string
  /** DIDs of the issuers the client accepts for the skill credential (a fixed list). */
  trustedIssuers?: string[]
  /**
   * Decides whether to trust the issuer of the agent's valid skill
   * credential, e.g. a Web of Trust score against the threshold of the action
   * (`trustEvaluator` in trust.ts). With neither a list nor an evaluator, any
   * issuer is accepted.
   */
  evaluator?: TrustEvaluator
}

/** One check made by the client. */
export interface ClientCheck {
  check: 'Agent Card' | 'presentation' | 'response' | 'subtree root'
  /** DID of the agent being verified. */
  did: string
  name: string
  result: CheckResult
}

export interface VerifiedAgent {
  did: string
  name: string
  accepted: boolean
  /** Reason of the last check, e.g. `accepted` or `revoked credential`. */
  reason: string
  card?: AgentCard
  cardUrl?: string
  checks: ClientCheck[]
  /** The server's nonce: single use, consumed by the next request. */
  serverNonce?: string
  durationMs: number
}

export interface SsiClientOptions {
  /** The client's own Veramo agent, with the keys of its DID. */
  actor: Actor
  identifier: IIdentifier
  /** Verify agents and sign requests (default `true`). */
  trust?: boolean
  /** How long the client's challenge nonce stays valid (default one minute). */
  nonceTtlMs?: number
  /** Reads status bits; required for credentials with a status entry. */
  statusChecker?: StatusChecker
  /** The client's task log (default: in memory). */
  taskLog?: TaskLog
  /** Receives every check, e.g. to write it to an event log. */
  onCheck?: (check: ClientCheck) => void
  /** Receives one readable line per step. */
  log?: (line: string) => void
}

/** ADK agent names must be JavaScript identifiers. */
export function adkAgentName(name: string): string {
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return /^[a-z_]/.test(id) ? id : `agent_${id}`
}

function messageOf(parts: Part[], options: { metadata?: Record<string, unknown>; contextId?: string } = {}): MessageSendParams {
  return {
    message: {
      kind: 'message',
      role: 'user',
      messageId: randomUUID(),
      parts,
      ...(options.contextId ? { contextId: options.contextId } : {}),
    },
    ...(options.metadata ? { metadata: options.metadata } : {}),
  }
}

const textPart = (text: string): Part => ({ kind: 'text', text })

/** The text parts of an A2A answer: a message's parts, or a task's artifacts (its status message if it has none). */
export function replyTexts(reply: Message | Task | undefined): string[] {
  if (!reply) return []
  const texts = (parts: ReadonlyArray<{ kind: string; text?: string }> | undefined) =>
    (parts ?? []).flatMap((part) => (part.kind === 'text' && typeof part.text === 'string' ? [part.text] : []))
  if (reply.kind === 'message') return texts(reply.parts)
  const fromArtifacts = (reply.artifacts ?? []).flatMap((artifact) => texts(artifact.parts))
  return fromArtifacts.length > 0 ? fromArtifacts : texts(reply.status?.message?.parts)
}

/** What a task request sends. */
export interface SendInput {
  /** The text of the message. */
  text?: string
  /** A data part, e.g. a delegated action and its constraints (`actionData`). */
  data?: Record<string, unknown>
  /** The A2A context the message belongs to (default: the task, if any). */
  contextId?: string
  /** The task the request belongs to: the request, the answer and the receipts become leaves of the conversation. */
  taskId?: string
  /** The step of the task, e.g. `quote` or `booking` (required with a task). */
  step?: string
  /** The delegation chain the request is made under, root first. */
  delegations?: string[]
}

/** The leaves of one exchange of a task, as recorded. */
export interface ExchangeLeaves {
  request: string
  /** The server's receipt of the request. */
  receipt: string
  /** The server's signed response. */
  response: string
  /** The client's receipt of the response, sent with the next request or when closing. */
  clientReceipt: string
}

/** The answer to a task request. */
export interface SendResult {
  reply?: Message | Task
  /** The text parts of the answer, joined. */
  text: string
  /** The text parts one by one, e.g. to parse each as JSON. */
  parts: string[]
  /** Why the request failed, e.g. the server refused it. */
  error?: string
  /** `true` when the answer brought a new nonce of the server for the next request. */
  nextNonce: boolean
  /** For a request of a task: the check of the server's signed response and receipt. */
  response?: TaskResponseVerification
  /** For a request of a task whose response verified: the leaves of the exchange. */
  leaves?: ExchangeLeaves
  durationMs: number
}

/** The outcome of closing a conversation. */
export interface ConversationClosing extends SubtreeRootCheck {
  /** The server's signed `subtree-root` leaf, recorded when the logs match. */
  leaf?: string
  durationMs: number
}

export class SsiClient {
  readonly trust: boolean
  /** The client's task log. */
  readonly taskLog: TaskLog
  private readonly a2aClients = new Map<string, Promise<Client>>()
  /** The client's receipts not yet delivered, by agent and task. */
  private readonly pendingReceipts = new Map<string, string[]>()

  constructor(private readonly options: SsiClientOptions) {
    this.trust = options.trust !== false
    this.taskLog = options.taskLog ?? new TaskLog()
  }

  get did(): string {
    return this.options.identifier.did
  }

  /** One A2A client per agent card, with the extension activated when the trust layer is on. */
  private a2aClient(card: AgentCard): Promise<Client> {
    const key = `${card.url} ${this.trust}`
    let client = this.a2aClients.get(key)
    if (!client) {
      client = (this.trust ? ssiClientFactory() : new ClientFactory()).createFromAgentCard(card)
      client.catch(() => this.a2aClients.delete(key))
      this.a2aClients.set(key, client)
    }
    return client
  }

  private record(check: ClientCheck['check'], agent: VerifiedAgent, result: CheckResult): void {
    const entry: ClientCheck = { check, did: agent.did, name: agent.name, result }
    agent.checks.push(entry)
    this.options.onCheck?.(entry)
  }

  /**
   * Verifies the agent behind a DID for `policy`: its Agent Card, then the
   * presentation it sends in answer to a challenge. The agent is accepted
   * only if both checks pass.
   */
  async verifyAgent(candidate: string | AgentCandidate, policy: AgentPolicy): Promise<VerifiedAgent> {
    if (typeof candidate === 'string') candidate = { did: candidate }
    const start = performance.now()
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100
    const checks: ClientCheck[] = []
    let name = candidate.name ?? candidate.did
    const record = (check: ClientCheck['check'], result: CheckResult) => {
      const entry: ClientCheck = { check, did: candidate.did, name, result }
      checks.push(entry)
      this.options.onCheck?.(entry)
    }

    if (!this.trust) {
      // Nothing is checked, but the card is still found through the DID: the index keeps only DIDs.
      const cardUrl = candidate.cardUrl ?? agentCardServices(await resolveDidDocument(this.options.actor, candidate.did))[0]
      if (!cardUrl) throw new Error(`no AgentCard service in the DID document of ${candidate.did}`)
      const card = (await fetchAgentCard(cardUrl)) as AgentCard
      return {
        did: candidate.did,
        name: candidate.name ?? card.name,
        accepted: true,
        reason: 'not verified (trust layer disabled)',
        card,
        cardUrl,
        checks,
        durationMs: elapsed(),
      }
    }

    // 1. DID document and Agent Card.
    const resolved = await resolveAndVerifyAgentCard(this.options.actor, candidate.did, { skill: policy.skill })
    if (typeof resolved.card?.name === 'string' && !candidate.name) name = resolved.card.name
    record('Agent Card', resolved)
    const base = { did: candidate.did, name, checks, ...(resolved.cardUrl ? { cardUrl: resolved.cardUrl } : {}) }
    if (!resolved.ok || !resolved.card) return { ...base, accepted: false, reason: resolved.reason, durationMs: elapsed() }
    const card = resolved.card as unknown as AgentCard
    this.options.log?.(`${name}: Agent Card verified (${String(resolved.details?.kid)})`)

    // 2. Challenge and presentation.
    const challenge = createChallenge(this.did)
    const issuedAt = Date.now()
    let response: unknown
    const challengeStart = performance.now()
    try {
      const client = await this.a2aClient(card)
      const reply = await client.sendMessage(messageOf([textPart('SSI challenge')], { metadata: { [EXTENSION_URI]: challenge } }))
      response = reply.kind === 'message' ? (reply as Message).metadata?.[EXTENSION_URI] : undefined
    } catch (e) {
      const result: CheckResult = {
        ok: false,
        reason: REASON.challengeResponse,
        durationMs: Math.round((performance.now() - challengeStart) * 100) / 100,
        details: { did: candidate.did, message: (e as Error).message },
      }
      record('presentation', result)
      return { ...base, accepted: false, reason: result.reason, card, durationMs: elapsed() }
    }
    const verification = await verifyChallengeResponse(this.options.actor, response, {
      challenge,
      did: candidate.did,
      issuedAt,
      maxAgeMs: this.options.nonceTtlMs ?? DEFAULT_NONCE_TTL_MS,
      skill: policy.skill,
      ...(policy.trustedIssuers ? { trustedIssuers: policy.trustedIssuers } : {}),
      ...(policy.evaluator ? { evaluator: policy.evaluator } : {}),
      ...(this.options.statusChecker ? { statusChecker: this.options.statusChecker } : {}),
    })
    // The time of the round trip, not only of the verification.
    const result = { ...verification, durationMs: Math.round((performance.now() - challengeStart) * 100) / 100 }
    delete (result as { serverNonce?: string }).serverNonce
    record('presentation', result)
    return {
      ...base,
      accepted: verification.ok,
      reason: verification.reason,
      card,
      ...(verification.serverNonce ? { serverNonce: verification.serverNonce } : {}),
      durationMs: elapsed(),
    }
  }

  private pendingKey(agent: VerifiedAgent, taskId: string): string {
    return `${agent.did} ${taskId}`
  }

  /**
   * Sends a task request to a verified agent with `message/send`. With the
   * trust layer, the request is signed over the agent's latest nonce, which
   * is used up; the answer brings the next one, kept in `agent.serverNonce`.
   * A refused request (an error from the server) brings none: verify the agent
   * again before the next request.
   *
   * A request of a task (`taskId` and `step`) is sent in the task's context
   * with the next exchange number of the conversation, and with the client's
   * receipts of the server's earlier responses. The server's signed response
   * and receipt are verified; when they are valid, the exchange is recorded
   * in the task log with the client's own receipt of the response.
   */
  async send(agent: VerifiedAgent, input: SendInput): Promise<SendResult> {
    if (!agent.card) throw new Error(`no Agent Card for ${agent.name}`)
    if (!agent.accepted) throw new Error(`${agent.name} was not accepted: ${agent.reason}`)
    if (input.taskId !== undefined && !input.step) throw new Error('a request of a task needs its step')
    const start = performance.now()
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100
    const parts: Part[] = [
      ...(input.text !== undefined ? [textPart(input.text)] : []),
      ...(input.data !== undefined ? [{ kind: 'data' as const, data: input.data }] : []),
    ]
    const contextId = input.contextId ?? input.taskId
    const params = messageOf(parts, contextId ? { contextId } : {})
    const task = this.trust && input.taskId !== undefined ? { taskId: input.taskId, step: input.step! } : undefined
    const pendingKey = task ? this.pendingKey(agent, task.taskId) : undefined
    let request: string | undefined
    let salt: string | undefined
    if (this.trust) {
      const nonce = agent.serverNonce
      if (!nonce) throw new Error(`no nonce from ${agent.name}: verify it again before sending another request`)
      delete agent.serverNonce
      const signed = await signTaskRequest(this.options.actor, this.options.identifier, {
        audience: agent.did,
        nonce,
        messageId: params.message.messageId,
        content: params.message.parts,
        ...(task ? { taskId: task.taskId, seq: this.taskLog.nextSeq(task.taskId, this.did, agent.did), step: task.step } : {}),
        ...(input.delegations ? { delegations: input.delegations } : {}),
        ...(pendingKey ? { receipts: this.pendingReceipts.get(pendingKey) ?? [] } : {}),
      })
      params.metadata = { [EXTENSION_URI]: signed }
      request = signed.request
      salt = signed.salt
    }
    let reply: Message | Task
    try {
      reply = await (await this.a2aClient(agent.card)).sendMessage(params)
    } catch (e) {
      return { text: '', parts: [], error: (e as Error).message, nextNonce: false, durationMs: elapsed() }
    }
    const answer = reply.metadata?.[EXTENSION_URI]
    const message = parseSsiMessage(answer)
    const nextNonce = this.trust && message?.type === 'task-response' && message.did === agent.did
    if (nextNonce && message?.type === 'task-response') agent.serverNonce = message.nonce
    const texts = replyTexts(reply)
    const result: SendResult = { reply, text: texts.join(''), parts: texts, nextNonce, durationMs: elapsed() }

    if (task && request && salt && pendingKey) {
      // The request was accepted: the receipts it carried were delivered.
      this.pendingReceipts.delete(pendingKey)
      const payload = answerPayload(reply)
      const check = await verifyTaskResponse(this.options.actor, answer, { server: agent.did, request, content: payload })
      this.record('response', agent, check)
      result.response = check
      if (check.ok && message?.type === 'task-response') {
        this.taskLog.record(request, { payload: params.message.parts, salt })
        this.taskLog.record(message.receipt!)
        this.taskLog.record(message.response!, { payload, salt: message.salt! })
        const clientReceipt = await signReceipt(this.options.actor, this.options.identifier, message.response!)
        this.taskLog.record(clientReceipt)
        this.pendingReceipts.set(pendingKey, [clientReceipt])
        result.leaves = { request, receipt: message.receipt!, response: message.response!, clientReceipt }
      }
    }
    result.durationMs = elapsed()
    this.options.log?.(`${agent.name}: answered in ${result.durationMs.toFixed(0)} ms${nextNonce ? ', with a new nonce' : ''}`)
    return result
  }

  /** Sends an SSI message that does not run the agent (close, co-sign request) and returns the SSI answer. */
  private async exchange(agent: VerifiedAgent, message: SsiMessage, contextId: string, text: string): Promise<unknown> {
    if (!agent.card) throw new Error(`no Agent Card for ${agent.name}`)
    const reply = await (await this.a2aClient(agent.card)).sendMessage(
      messageOf([textPart(text)], { metadata: { [EXTENSION_URI]: message }, contextId }),
    )
    return reply.metadata?.[EXTENSION_URI]
  }

  /**
   * Closes the conversation of a task with an agent: sends the client's last
   * receipts, gets the agent's signed root of the conversation, and checks it
   * against the client's own copy. When they match, the root enters the
   * client's task log, and so its task tree.
   */
  async closeConversation(agent: VerifiedAgent, taskId: string): Promise<ConversationClosing> {
    const start = performance.now()
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100
    const key = this.pendingKey(agent, taskId)
    let answer: unknown
    let error: string | undefined
    try {
      answer = await this.exchange(agent, { type: 'close', did: this.did, taskId, receipts: this.pendingReceipts.get(key) ?? [] }, taskId, 'SSI close')
    } catch (e) {
      error = (e as Error).message
    }
    const message = parseSsiMessage(answer)
    let closing: ConversationClosing
    if (message?.type !== 'subtree-root' || message.did !== agent.did) {
      const ours = conversationTree(this.taskLog, taskId, this.did, agent.did)
      closing = { ok: false, reason: REASON.responseMissing, ours: { root: ours.root, size: ours.size }, durationMs: elapsed() }
      this.record('subtree root', agent, { ok: false, reason: closing.reason, durationMs: closing.durationMs, details: { ...(error ? { message: error } : {}) } })
      return closing
    }
    this.pendingReceipts.delete(key)
    const check = await verifySubtreeRoot(this.options.actor, message.leaf, { server: agent.did, client: this.did, taskId, log: this.taskLog })
    if (check.ok) this.taskLog.record(message.leaf)
    closing = { ...check, leaf: message.leaf, durationMs: elapsed() }
    this.record('subtree root', agent, {
      ok: check.ok,
      reason: check.reason,
      durationMs: closing.durationMs,
      details: { ours: check.ours, theirs: check.claims ? { root: check.claims.root, size: check.claims.size } : undefined },
    })
    return closing
  }

  /** Carries co-sign requests to the agents (cosign.ts), by their DID. */
  cosignTransport(agents: VerifiedAgent[]): CosignTransport {
    return async (target, request) => {
      const agent = agents.find((a) => a.did === target.did)
      if (!agent) throw new Error(`no verified agent with DID ${target.did}`)
      return this.exchange(agent, request, request.taskId, 'SSI co-sign request')
    }
  }

  /**
   * An ADK `RemoteA2AAgent` that sends one request to `agent`, signed over the
   * nonce it got during verification. The nonce is single use, and this path
   * does not read the next one: verify the agent again before sending another
   * request, or use {@link send}.
   */
  remoteAgent(agent: VerifiedAgent, options: { name?: string } = {}): RemoteA2AAgent {
    if (!agent.card) throw new Error(`no Agent Card for ${agent.name}`)
    if (!agent.accepted) throw new Error(`${agent.name} was not accepted: ${agent.reason}`)
    const card = agent.card
    return new RemoteA2AAgent({
      name: options.name ?? adkAgentName(card.name),
      description: card.description,
      agentCard: card,
      // Do not forward the metadata of the request this client is serving.
      metadata: {},
      ...(this.trust
        ? {
            clientFactory: ssiClientFactory(),
            beforeRequestCallbacks: [async (_ctx: unknown, params: MessageSendParams) => this.signRequest(agent, params)],
          }
        : {}),
    })
  }

  private async signRequest(agent: VerifiedAgent, params: MessageSendParams): Promise<void> {
    const nonce = agent.serverNonce
    if (!nonce) throw new Error(`no nonce from ${agent.name}: verify it again before sending another request`)
    delete agent.serverNonce
    const signed = await signTaskRequest(this.options.actor, this.options.identifier, {
      audience: agent.did,
      nonce,
      messageId: params.message.messageId,
      content: params.message.parts,
    })
    params.metadata = { ...params.metadata, [EXTENSION_URI]: signed }
    this.options.log?.(`${agent.name}: task request signed over its nonce`)
  }
}

export interface RemoteReply {
  /** Text of the remote agent's answer: its text parts, joined. */
  text: string
  /** The text parts one by one, e.g. to parse each as JSON. */
  parts: string[]
  /** Error reported by `RemoteA2AAgent`, e.g. a refused request or a failed task. */
  error?: string
  durationMs: number
}

/** Sends `text` to a remote agent through its own ADK runner, and collects its answer. */
export async function askRemoteAgent(remote: RemoteA2AAgent, text: string, userId = 'client'): Promise<RemoteReply> {
  const runner = new InMemoryRunner({ agent: remote, appName: remote.name })
  const start = performance.now()
  const texts: string[] = []
  let error: string | undefined
  for await (const event of runner.runEphemeral({ userId, newMessage: { role: 'user', parts: [{ text }] } })) {
    if (event.errorMessage) error = event.errorMessage
    for (const part of event.content?.parts ?? []) if (part.text && !part.thought) texts.push(part.text)
  }
  return {
    text: texts.join(''),
    parts: texts,
    ...(error !== undefined ? { error } : {}),
    durationMs: Math.round((performance.now() - start) * 100) / 100,
  }
}
