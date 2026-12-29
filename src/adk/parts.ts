/**
 * What the SSI layer reads in the parts of A2A messages: the payload of an
 * answer, as both sides sign and check it, and the delegated action a
 * request asks for.
 */
import type { Message, Part, Task } from '@a2a-js/sdk'
import type { ConstraintSet } from '../constraints.js'

export { type ActionRequest, actionRequestOf } from '../delegation.js'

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

/** The data of a part that asks for a delegated action. */
export function actionData(action: string, constraints: ConstraintSet, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...extra, action, constraints }
}
