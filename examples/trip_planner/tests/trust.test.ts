/**
 * The Web of Trust of the trip planner, as the AI Assistant sees it: the
 * exact scores of every issuer, and the decision on every agent from its
 * presentation, against the threshold of the action it would be asked to do.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  createPresentation,
  createStatusChecker,
  DEFAULT_TRUST_THRESHOLDS,
  describeTrustPath,
  type LocalChain,
  randomNonce,
  resolveDidDocument,
  startLocalChain,
  thresholdFor,
  trustEvaluator,
  verifyPresentation,
  type WebOfTrust,
} from 'trust-aware-agentic-ai'
import { assistantWebOfTrust } from '../assistant/policy.js'
import { type IssuersWeb, serveIssuersWeb } from '../issuers/web.js'
import { type World, setupWorld } from '../issuers/setup.js'
import { openWorldActor, type WorldActor } from '../world/actors.js'
import {
  AGENT_IDS,
  AGENTS,
  type AgentId,
  ENDORSEMENTS,
  EXPECTED_DECISIONS,
  EXPECTED_ISSUER_SCORES,
  type IssuerId,
  ISSUER_IDS,
  nameOfDid,
  SKILL,
} from '../world/cast.js'
import { TEST_AGENT_PORTS, TEST_CHAIN_PORTS, TEST_ISSUERS_WEB_PORTS, tempDir } from './helpers.js'

/** What each agent would be asked to do, as in the trip: quotes for the currency agent, bookings within the budgets for the others. */
const RISK = {
  [SKILL.flight]: { kind: 'booking', amount: { amount: 350, currency: 'EUR' } },
  [SKILL.hotel]: { kind: 'booking', amount: { amount: 450, currency: 'EUR' } },
  [SKILL.tour]: { kind: 'booking', amount: { amount: 80, currency: 'EUR' } },
  [SKILL.currency]: { kind: 'quote' },
} as const

describe("the trip planner's Web of Trust", { timeout: 180_000 }, () => {
  const data = tempDir('trust')
  let chain: LocalChain | undefined
  let web: IssuersWeb | undefined
  let world: World
  let assistant: WorldActor
  let trust: WebOfTrust
  const name = (did: string) => nameOfDid(world.deployment.dids, did)

  before(async () => {
    chain = await startLocalChain({ port: TEST_CHAIN_PORTS.trust })
    const dataDir = path.join(data.dir, 'world')
    world = await setupWorld({
      rpcUrl: chain.rpcUrl,
      dataDir,
      agentPorts: TEST_AGENT_PORTS.trust,
      issuersWebPort: TEST_ISSUERS_WEB_PORTS.trust,
    })
    web = await serveIssuersWeb({ dataDir, port: TEST_ISSUERS_WEB_PORTS.trust })
    assistant = await openWorldActor(world.deployment, 'assistant')
    trust = assistantWebOfTrust(assistant.actor, world.deployment)
  })

  after(async () => {
    await assistant?.actor.close()
    await web?.close()
    await chain?.stop()
    data.cleanup()
  })

  it('publishes the list of every endorsed issuer at the EndorsementList service of its DID document', async () => {
    const endorsed = new Set(ENDORSEMENTS.map((e) => e.endorsed))
    for (const id of ISSUER_IDS) {
      const document = await resolveDidDocument(assistant.actor, world.deployment.dids[id])
      const lists = (document.service ?? []).filter((s) => s.type === 'EndorsementList')
      assert.equal(lists.length, endorsed.has(id) ? 1 : 0, id)
    }
    assert.equal(world.deployment.endorsements.length, ENDORSEMENTS.length)
    assert.deepEqual(world.deployment.revocations.map((r) => [r.issuer, r.holder]), [['caa', 'flight-b']])
  })

  it('scores every issuer exactly as expected', async () => {
    for (const id of ISSUER_IDS) {
      const { skill, score } = EXPECTED_ISSUER_SCORES[id as IssuerId]
      const result = await trust.scoreIssuer(world.deployment.dids[id], skill)
      assert.equal(result.score, score, `${id}: ${result.paths.map((p) => describeTrustPath(p, name)).join('; ')}`)
      assert.deepEqual(result.problems, [], id)
      assert.deepEqual(result.truncated, [], id)
    }
  })

  it('finds the two independent paths to the Tourism Board', async () => {
    const result = await trust.scoreIssuer(world.deployment.dids['tourism-board'], SKILL.tour)
    assert.deepEqual(result.paths.map((p) => describeTrustPath(p, name)), [
      'National Tourism Agency → Guides Association → Tourism Board (0.9 × 0.8 = 0.72)',
      'National Tourism Agency → Tourism Board (0.6)',
    ])
  })

  it('decides on every agent from its presentation: four accepted, three rivals rejected for the expected reasons', async () => {
    const statusChecker = createStatusChecker({ provider: assistant.actor.provider, chainId: world.deployment.network.chainId })
    const decisions: Record<string, { accepted: boolean; reason: string; score?: number }> = {}
    for (const id of AGENT_IDS) {
      const agent = await openWorldActor(world.deployment, id)
      try {
        const credentials = (await agent.actor.agent.dataStoreORMGetVerifiableCredentials()).map((c) => c.verifiableCredential)
        assert.equal(credentials.length, 1, id)
        const nonce = randomNonce()
        const presentation = await createPresentation(agent.actor, {
          holder: agent.identifier.did,
          credentials,
          challenge: nonce,
          verifier: assistant.identifier.did,
        })
        const { skill } = AGENTS[id as AgentId]
        const { threshold } = thresholdFor(DEFAULT_TRUST_THRESHOLDS, RISK[skill])
        const result = await verifyPresentation(assistant.actor, presentation, {
          challenge: nonce,
          skill,
          statusChecker,
          evaluator: trustEvaluator(trust, { threshold }),
        })
        const score = result.details?.score
        decisions[id] = { accepted: result.ok, reason: result.reason, ...(typeof score === 'number' ? { score } : {}) }
      } finally {
        await agent.actor.close()
      }
    }
    assert.deepEqual(decisions, EXPECTED_DECISIONS)
  })
})
