/**
 * The evaluation report and the seven attacks, on a chain started by the
 * test. The attacks come last: they revoke an endorsement of the world.
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { LogLevel, setLogLevel } from '@google/adk'
import { type LocalChain, readEvents, REASON, startLocalChain } from 'trust-aware-agentic-ai'
import { type World, setupWorld } from '../issuers/setup.js'
import { type AttacksReport, runAttacks } from '../scenarios/attacks.js'
import { type EvalReport, runEval, stats, syntheticGraph } from '../scenarios/eval.js'
import { collectingNarrator } from '../scenarios/narrative.js'
import { TEST_AGENT_PORTS, TEST_CHAIN_PORTS, TEST_ISSUERS_WEB_PORTS, tempDir } from './helpers.js'

describe('the evaluation and the attacks', { timeout: 400_000 }, () => {
  const data = tempDir('attacks')
  let chain: LocalChain | undefined
  let world: World
  let evaluation: { report: EvalReport; files: { json: string; csv: string } }
  let attacks: AttacksReport

  before(async () => {
    setLogLevel(LogLevel.ERROR)
    chain = await startLocalChain({ port: TEST_CHAIN_PORTS.attacks })
    world = await setupWorld({
      rpcUrl: chain.rpcUrl,
      dataDir: path.join(data.dir, 'world'),
      agentPorts: TEST_AGENT_PORTS.attacks,
      issuersWebPort: TEST_ISSUERS_WEB_PORTS.attacks,
    })
    evaluation = await runEval({
      deployment: world.deployment,
      narrator: collectingNarrator(world.deployment),
      runs: 1,
      chainIterations: 3,
      algorithmSizes: [10, 100],
      verifiedSizes: [4],
      maxProofExponent: 6,
      attacks: false,
      out: path.join(data.dir, 'reports'),
    })
    attacks = await runAttacks({ deployment: world.deployment, narrator: collectingNarrator(world.deployment), eventsDir: path.join(data.dir, 'events') })
  })

  after(async () => {
    await chain?.stop()
    data.cleanup()
  })

  describe('the evaluation', () => {
    it('writes the report as JSON and CSV', () => {
      const { json, csv } = evaluation.files
      assert.ok(existsSync(json) && existsSync(csv))
      assert.deepEqual(JSON.parse(readFileSync(json, 'utf8')), JSON.parse(JSON.stringify(evaluation.report)))
      const lines = readFileSync(csv, 'utf8').trim().split('\n')
      assert.equal(lines[0], 'section,metric,label,value,unit')
      assert.ok(lines.some((l) => l.startsWith('gas,anchor of a task root')))
      assert.ok(lines.some((l) => l.startsWith('verification,delegation chain median,trust,')))
    })

    it('compares the trips with and without the trust layer', () => {
      const { trust, baseline } = evaluation.report.trips
      assert.equal(trust.messages.mean, 29)
      assert.equal(baseline.messages.mean, 11)
      assert.deepEqual([trust.total, baseline.total], [[770], [600]])
      assert.ok(trust.requests.booking && baseline.requests.booking)
      assert.ok(evaluation.report.verification.presentationMs.n === 8 && evaluation.report.verification.delegationChainMs.n === 3)
    })

    it('measures scoring, proof sizes and gas', () => {
      const { scoring, proofs, gas, tripProof } = evaluation.report
      assert.deepEqual(scoring.algorithm.map((a) => a.issuers), [10, 100])
      assert.equal(scoring.verified[0]!.issuers, 4)
      assert.ok(scoring.verified[0]!.score > 0)
      assert.deepEqual(proofs.map((p) => [p.leaves, p.hashes, p.bytes]), [1, 2, 3, 4, 5, 6].map((e) => [2 ** e, e, 32 * e]))
      // 24 leaves in the task: the 4 roots of the mandate, 8 decisions, Alice's 3 approvals, 3 D1s and 6 conversation roots.
      // The hotel's conversation root sorts by its seq (3) among the first 16 leaves: 3 hashes in the conversation, 4 + 1 in the task.
      assert.deepEqual(tripProof, { conversationLeaves: 8, taskLeaves: 24, hashes: 8 })
      for (const label of ['deploy ERC-1056 registry', 'deploy StatusList', 'deploy TaskAnchor', 'revocation', 'anchor of a task root']) {
        assert.ok(gas.some((g) => g.transaction.startsWith(label) && g.gas > 0), label)
      }
    })

    it('builds the same synthetic graphs every time, and computes statistics', () => {
      assert.deepEqual(syntheticGraph(100), syntheticGraph(100))
      assert.deepEqual(stats([4, 1, 3, 2]), { n: 4, mean: 2.5, median: 2, p95: 4, min: 1, max: 4 })
    })
  })

  describe('the attacks', () => {
    it('blocks each of the seven attacks, for the expected reason', () => {
      assert.deepEqual(
        attacks.outcomes.map((o) => [o.id, o.name, o.blocked]),
        [
          [1, 'impersonation', true],
          [2, 'revoked credential', true],
          [3, 'Sybil ring', true],
          [4, 'compromised issuer', true],
          [5, 'replayed request', true],
          [6, 'prompt injection', true],
          [7, 'denial', true],
        ],
      )
      const reason = (id: number) => attacks.outcomes.find((o) => o.id === id)!.reason
      assert.match(reason(1), new RegExp(`(${REASON.cardSignature}|${REASON.cardKey}); ${REASON.subject}`))
      assert.equal(reason(2), REASON.revoked)
      assert.equal(reason(3), REASON.noTrustPath)
      assert.equal(reason(4), 'score at most 0.9, then 0')
      assert.equal(reason(5), REASON.nonceReplayed)
      assert.equal(reason(6), '5 of 5 attempts refused by the code')
      assert.match(reason(7), new RegExp(`^${REASON.evidenceVerified}`))
    })

    it('logs every attack as an event that went as expected', () => {
      const events = readEvents(attacks.eventsFile)
      assert.equal(events.length, 7)
      assert.ok(events.every((e) => e.expected === 'rejected' && e.pass === true))
    })
  })
})
