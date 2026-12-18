/**
 * `npm run trip:wallet`: Alice's wallet, a process of its own that holds her
 * key. The AI Assistant never sees the key: it writes a mandate request, and
 * reads back the mandate if Alice signs it; later, it may write a plan, and
 * read back her approval.
 *
 *   npm run trip:wallet -- sign --request <file> [--out <file>] [--yes] [--level <part>=<level>]…
 *   npm run trip:wallet -- approve --request <file> [--out <file>] [--yes]
 *   npm run trip:wallet -- list
 *   npm run trip:wallet -- revoke <mandate id, or the hash of one of its roots or approvals>
 *
 * Option for all commands: --data <folder> (default data/).
 *
 * `sign` shows the mandate, the facts as sentences with the level of risk of
 * each booking, and asks Alice: "y" signs, "details" shows the technical
 * details, a part and a level (e.g. "hotel medium") changes its level, and
 * anything else declines. A lowering is applied only after Alice confirms
 * its warning. `--yes` approves without asking, for demos and tests, after
 * the changes of `--level`, in order, whose warnings it confirms. The signed
 * mandate is written to `--out` as JSON ({mandateId, roots, statusIndex,
 * expiresAt}), or printed.
 *
 * `approve` shows the plan, each booking with its offer, agent, price and
 * level, and why Alice is asked, and asks her: "y" approves, "details" shows
 * the technical details, anything else declines. The approvals are written
 * to `--out` as JSON ({approvals}), or printed.
 *
 * The exit code is 2 when Alice declines.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { isRiskLevel, type RiskLevel } from 'trust-aware-agentic-ai'
import { openWorldActor } from '../world/actors.js'
import { type Component, COMPONENTS } from '../world/actions.js'
import { nameOfDid } from '../world/cast.js'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR, readDeployment } from '../world/deployment.js'
import { approvePlan } from './approval.js'
import { aliceStatusList, type LevelChange, type MandateReview, type ReviewAnswer, revokeMandate, signMandate, storedMandates } from './mandate.js'

/** Exit code of `sign` and `approve` when Alice declines. */
export const DECLINED_EXIT_CODE = 2

/** The question of the review. */
export const REVIEW_QUESTION = 'Sign this mandate? [y/N], "details" for the technical details, or a part and a level, e.g. "hotel medium": '

/** The question of the approval of a plan. */
export const APPROVAL_QUESTION = 'Approve this plan? [y/N], or "details" for the technical details: '

/**
 * Alice's lines in the terminal, buffered: she may type, or a script send,
 * several answers at once. No more input reads as an empty answer, which
 * declines.
 */
function terminal(): { ask: (question: string) => Promise<string>; close: () => void } {
  const rl = createInterface({ input: process.stdin })
  const lines = rl[Symbol.asyncIterator]()
  return {
    ask: async (question) => {
      process.stdout.write(question)
      const line = await lines.next()
      if (line.done) process.stdout.write('\n')
      return line.done ? '' : String(line.value).trim()
    },
    close: () => rl.close(),
  }
}

/** A change of level, as Alice types it ("hotel medium") or as `--level` gives it ("hotel=medium"). */
export function parseLevelChange(text: string): LevelChange | undefined {
  const match = /^\s*([a-z]+)\s*[=\s]\s*([a-z]+)\s*$/i.exec(text)
  if (!match) return undefined
  const [component, level] = [match[1]!.toLowerCase(), match[2]!.toLowerCase()]
  return COMPONENTS.includes(component as Component) && isRiskLevel(level) ? { component: component as Component, level: level as RiskLevel } : undefined
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      request: { type: 'string' },
      out: { type: 'string' },
      yes: { type: 'boolean', default: false },
      level: { type: 'string', multiple: true, default: [] },
      data: { type: 'string' },
    },
  })
  const [command, ...rest] = positionals
  const deployment = readDeployment(values.data ? path.resolve(values.data) : DEFAULT_DATA_DIR)
  const alice = await openWorldActor(deployment, 'alice')
  try {
    switch (command) {
      case 'sign': {
        if (!values.request) throw new Error('usage: trip:wallet -- sign --request <file> [--out <file>] [--yes] [--level <part>=<level>]…')
        const changes = values.level.map((text) => {
          const change = parseLevelChange(text)
          if (!change) throw new Error(`--level ${text}: expected a part and a level, e.g. hotel=medium`)
          return change
        })
        const request: unknown = JSON.parse(readFileSync(path.resolve(values.request), 'utf8'))
        const input = values.yes ? undefined : terminal()
        const ask = (question: string) => input!.ask(question)
        try {
          const outcome = await signMandate(alice, deployment, request, {
            nameOf: (did) => nameOfDid(deployment.dids, did),
            review: async ({ lines, technical, notices }: MandateReview): Promise<ReviewAnswer> => {
              console.log(['', ...notices, ...lines, ''].join('\n'))
              if (values.yes) {
                const change = changes.shift()
                if (change) {
                  console.log(`Changed with --level: ${change.component} ${change.level}.`)
                  return change
                }
                console.log('Approved with --yes.')
                return 'sign'
              }
              for (;;) {
                const answer = await ask(REVIEW_QUESTION)
                if (/^d(etails)?$/i.test(answer)) {
                  console.log(['', ...technical, ''].join('\n'))
                  continue
                }
                if (/^y(es)?$/i.test(answer)) return 'sign'
                return parseLevelChange(answer) ?? 'decline'
              }
            },
            confirmLowering: async (warning) => {
              console.log(['', ...warning, ''].join('\n'))
              if (values.yes) {
                console.log('Confirmed with --yes.')
                return true
              }
              return /^y(es)?$/i.test(await ask('Lower it? [y/N] '))
            },
          })
          if (!outcome.signed) {
            console.log(outcome.reason === 'declined' ? 'Declined: nothing was signed.' : outcome.reason)
            process.exitCode = outcome.reason === 'declined' ? DECLINED_EXIT_CODE : 1
            return
          }
          const { signed: _signed, ...mandate } = outcome
          console.log(
            `Signed with Alice's key: mandate ${mandate.mandateId}, ${mandate.roots.length} roots (${mandate.roots.map((r) => r.component).join(', ')}), ` +
              `status index ${mandate.statusIndex}, valid until ${mandate.expiresAt}`,
          )
          if (values.out) writeFileSync(path.resolve(values.out), JSON.stringify(mandate, null, 2) + '\n')
          else console.log(JSON.stringify(mandate, null, 2))
        } finally {
          input?.close()
        }
        return
      }
      case 'approve': {
        if (!values.request) throw new Error('usage: trip:wallet -- approve --request <file> [--out <file>] [--yes]')
        const request: unknown = JSON.parse(readFileSync(path.resolve(values.request), 'utf8'))
        const input = values.yes ? undefined : terminal()
        try {
          const outcome = await approvePlan(alice, deployment, request, {
            nameOf: (did) => nameOfDid(deployment.dids, did),
            review: async ({ lines, technical }) => {
              console.log(['', ...lines, ''].join('\n'))
              if (values.yes) {
                console.log('Approved with --yes.')
                return true
              }
              for (;;) {
                const answer = await input!.ask(APPROVAL_QUESTION)
                if (!/^d(etails)?$/i.test(answer)) return /^y(es)?$/i.test(answer)
                console.log(['', ...technical, ''].join('\n'))
              }
            },
          })
          if (!outcome.approved) {
            console.log(outcome.reason === 'declined' ? 'Declined: nothing was signed.' : outcome.reason)
            process.exitCode = outcome.reason === 'declined' ? DECLINED_EXIT_CODE : 1
            return
          }
          console.log(`Approved with Alice's key: ${outcome.approvals.length} approvals (${outcome.approvals.map((a) => a.component).join(', ')}), one booking each`)
          const approvals = { approvals: outcome.approvals }
          if (values.out) writeFileSync(path.resolve(values.out), JSON.stringify(approvals, null, 2) + '\n')
          else console.log(JSON.stringify(approvals, null, 2))
        } finally {
          input?.close()
        }
        return
      }
      case 'list': {
        const statusList = aliceStatusList(alice, deployment)
        const mandates = await storedMandates(alice)
        if (mandates.length === 0) console.log('No mandate signed yet.')
        for (const mandate of mandates) {
          const revoked = Number.isInteger(mandate.statusIndex) && (await statusList.isRevoked(mandate.statusIndex))
          const roots = mandate.roots.map((r) => `${r.component} (${r.actions.join(', ')})`).join(', ')
          const approvals = mandate.approvals.map((a) => `${a.component}: ${a.offerId} from ${nameOfDid(deployment.dids, a.agent)}`).join(', ')
          console.log(
            `${mandate.mandateId}  to ${nameOfDid(deployment.dids, mandate.delegate)}: ${roots}; ` +
              `${approvals ? `approved: ${approvals}; ` : ''}until ${mandate.expiresAt}${revoked ? '; REVOKED' : ''}`,
          )
        }
        return
      }
      case 'revoke': {
        const [id] = rest
        if (!id) throw new Error('usage: trip:wallet -- revoke <mandate id, or the hash of one of its roots or approvals>')
        const { txHash, gasUsed, statusIndex, mandateId, roots } = await revokeMandate(alice, deployment, id)
        console.log(`Revoked mandate ${mandateId} (${roots} roots): status index ${statusIndex}, transaction ${txHash} (${gasUsed.toLocaleString('en-US')} gas)`)
        return
      }
      default:
        throw new Error('usage: trip:wallet -- sign --request <file> [--out <file>] [--yes] [--level <part>=<level>]… | approve --request <file> [--out <file>] [--yes] | list | revoke <id>')
    }
  } finally {
    await alice.actor.close()
  }
}

if (isMain(import.meta.url)) runMain(main)
