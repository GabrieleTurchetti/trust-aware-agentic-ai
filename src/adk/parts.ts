/**
 * What the SSI layer reads in the parts of A2A messages: the payload of an
 * answer, as both sides sign and check it, and the delegated action a
 * request asks for.
 */
import type { Message, Part, Task } from '@a2a-js/sdk'
import type { ConstraintSet } from '../constraints.js'

/**
 * The payload of an answer: the parts of a message, or of the artifacts of a
 * task (those of its status message when it has no artifact). The server
 * signs its hash in its response; the client checks it against what it
 * received.
 */
export function answerPayload(answer: Message | Task): Part[] {
  if (answer.kind === 'message') return answer.parts
  const parts = (answer.artifacts ?? []).flatMap((artifact) => artifact.parts)
  return parts.length > 0 ? parts : (answer.status?.message?.parts ?? [])
}

/** A delegated action asked for in a request. */
export interface ActionRequest {
  action: string
  /** The request's parameters, as a constraint set (e.g. `maxAmount`: the most it may spend). */
  constraints: Record<string, unknown>
  /** The whole data of the part, e.g. with the offer being booked. */
  data: Record<string, unknown>
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The delegated action a request asks for: its first data part with a string `action` and an object `constraints`. */
export function actionRequestOf(parts: readonly Part[]): ActionRequest | undefined {
  for (const part of parts) {
    if (part.kind !== 'data' || !isObject(part.data)) continue
    const { action, constraints } = part.data
    if (typeof action === 'string' && isObject(constraints)) return { action, constraints, data: part.data }
  }
  return undefined
}

/** The data of a part that asks for a delegated action. */
export function actionData(action: string, constraints: ConstraintSet, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...extra, action, constraints }
}
