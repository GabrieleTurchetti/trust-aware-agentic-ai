/**
 * `npm run trip:wallet`: Alice's wallet, a process of its own that holds her
 * key. The AI Assistant never sees the key: it writes a mandate request, and
 * reads back the mandate if Alice signs it.
 *
 *   npm run trip:wallet -- sign --request <file> [--out <file>] [--yes]
 *   npm run trip:wallet -- list
 *   npm run trip:wallet -- revoke <hash>
 *
 * Option for all commands: --data <folder> (default data/).
 *
 * `sign` shows the mandate, rendered from its fields, and asks Alice to
 * confirm; `--yes` approves without asking, for demos and tests. The signed
 * mandate is written to `--out` as JSON ({jwt, hash, statusIndex,
 * expiresAt}), or printed. The exit code is 2 when Alice declines.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { credentialJwt, jwtHash } from 'trust-aware-agentic-ai'
import { openWorldActor } from '../world/actors.js'
import { nameOfDid } from '../world/cast.js'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR, readDeployment } from '../world/deployment.js'
import { aliceStatusList, revokeMandate, signedMandates, signMandate } from './mandate.js'

/** Exit code of `sign` when Alice declines. */
export const DECLINED_EXIT_CODE = 2

async function ask(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim())
  } catch {
    return false
  } finally {
    rl.close()
  }
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      request: { type: 'string' },
      out: { type: 'string' },
      yes: { type: 'boolean', default: false },
      data: { type: 'string' },
    },
  })
  const [command, ...rest] = positionals
  const deployment = readDeployment(values.data ? path.resolve(values.data) : DEFAULT_DATA_DIR)
  const alice = await openWorldActor(deployment, 'alice')
  try {
    switch (command) {
      case 'sign': {
        if (!values.request) throw new Error('usage: trip:wallet -- sign --request <file> [--out <file>] [--yes]')
        const request: unknown = JSON.parse(readFileSync(path.resolve(values.request), 'utf8'))
        const outcome = await signMandate(alice, deployment, request, {
          nameOf: (did) => nameOfDid(deployment.dids, did),
          confirm: async (lines) => {
            console.log(['', ...lines, ''].join('\n'))
            if (values.yes) {
              console.log('Approved with --yes.')
              return true
            }
            return ask('Sign this mandate? [y/N] ')
          },
        })
        if (!outcome.signed) {
          console.log(outcome.reason === 'declined' ? 'Declined: nothing was signed.' : outcome.reason)
          process.exitCode = outcome.reason === 'declined' ? DECLINED_EXIT_CODE : 1
          return
        }
        const { signed: _signed, ...mandate } = outcome
        console.log(`Signed with Alice's key: mandate ${mandate.hash} (status index ${mandate.statusIndex}), valid until ${mandate.expiresAt}`)
        if (values.out) writeFileSync(path.resolve(values.out), JSON.stringify(mandate, null, 2) + '\n')
        else console.log(mandate.jwt)
        return
      }
      case 'list': {
        const statusList = aliceStatusList(alice, deployment)
        const mandates = await signedMandates(alice)
        if (mandates.length === 0) console.log('No mandate signed yet.')
        for (const vc of mandates) {
          const index = Number(vc.credentialStatus?.statusListIndex)
          const revoked = Number.isInteger(index) && (await statusList.isRevoked(index))
          const subject = vc.credentialSubject as { id?: string; actions?: string[] }
          console.log(
            `${jwtHash(credentialJwt(vc))}  to ${nameOfDid(deployment.dids, subject.id)}: ${(subject.actions ?? []).join(', ')}; ` +
              `until ${String(vc.expirationDate)}${revoked ? '; REVOKED' : ''}`,
          )
        }
        return
      }
      case 'revoke': {
        const [hash] = rest
        if (!hash) throw new Error('usage: trip:wallet -- revoke <hash>')
        const { txHash, gasUsed, statusIndex } = await revokeMandate(alice, deployment, hash)
        console.log(`Revoked mandate ${hash}: status index ${statusIndex}, transaction ${txHash} (${gasUsed.toLocaleString('en-US')} gas)`)
        return
      }
      default:
        throw new Error('usage: trip:wallet -- sign --request <file> [--out <file>] [--yes] | list | revoke <hash>')
    }
  } finally {
    await alice.actor.close()
  }
}

if (isMain(import.meta.url)) runMain(main)
