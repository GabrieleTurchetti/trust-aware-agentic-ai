/**
 * `npm run trip:arbiter`: the arbiter, a process of its own with its own key.
 *
 *   npm run trip:arbiter -- --dispute <file> [--out <file>] [--data <folder>]
 *
 * It reads a dispute (a claim and its evidence), verifies the evidence
 * against the chain, applies the rule overcharge-v1, prints its report, signs
 * a RulingCredential and publishes its record in the RulingRegistry; the
 * outcome is written to `--out` as JSON ({outcome, summary, ruling,
 * rulingHash, blockNumber}). `npm run trip:dispute` runs it.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { withNames } from '../scenarios/narrative.js'
import { openWorldActor } from '../world/actors.js'
import { isMain, runMain } from '../world/cli.js'
import { DEFAULT_DATA_DIR, readDeployment } from '../world/deployment.js'
import { type Dispute, ruleOnDispute } from './rule.js'

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { dispute: { type: 'string' }, out: { type: 'string' }, data: { type: 'string' } } })
  if (!values.dispute) throw new Error('usage: trip:arbiter -- --dispute <file> [--out <file>] [--data <folder>]')
  const deployment = readDeployment(values.data ? path.resolve(values.data) : DEFAULT_DATA_DIR)
  const dispute = JSON.parse(readFileSync(path.resolve(values.dispute), 'utf8')) as Dispute
  const arbiter = await openWorldActor(deployment, 'arbiter')
  try {
    const ruling = await ruleOnDispute(arbiter, deployment, dispute)
    for (const line of ruling.lines) console.log(withNames(deployment, line))
    if (values.out) {
      const out = {
        outcome: ruling.outcome,
        summary: ruling.summary,
        ruling: ruling.ruling ?? null,
        rulingHash: ruling.published?.rulingHash ?? null,
        blockNumber: ruling.published?.blockNumber ?? null,
      }
      writeFileSync(path.resolve(values.out), JSON.stringify(out, null, 2) + '\n')
    }
  } finally {
    await arbiter.actor.close()
  }
}

if (isMain(import.meta.url)) runMain(main)
