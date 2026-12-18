/**
 * The Web of Trust of the trip planner, as the AI Assistant sees it: the
 * exact scores of every issuer, the decision on every agent from its
 * presentation, against the bar of the booking it would be asked to make in
 * Alice's mandate (or the quote bar), and the trust in the arbiter.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  assessRisk,
  BARS,
  createPresentation,
  createStatusChecker,
  describeTrustPath,
  identityAddress,
  type LocalChain,
  randomNonce,
  resolveDidDocument,
  startLocalChain,
  trustEvaluator,
  verifyPresentation,
  type WebOfTrust,
  webOfTrustArbiterTrust,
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

const eur = (amount: number) => ({ amount, currency: 'EUR' })

/**
 * The bar each agent faces in the trip: the level the rule gives its booking
 * in Alice's mandate (a refundable flight up to €350, a hotel up to €450 that
 * may be non-refundable, a refundable tour up to €80), or the quote bar for
 * the currency agent.
 */
const BAR = {
  [SKILL.flight]: BARS[assessRisk({ amount: eur(350), nonRefundableAllowed: false, context: [] }).level],
  [SKILL.hotel]: BARS[assessRisk({ amount: eur(450), nonRefundableAllowed: true, context: [] }).level],
  [SKILL.tour]: BARS[assessRisk({ amount: eur(80), nonRefundableAllowed: false, context: [] }).level],
  [SKILL.currency]: BARS.quote,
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

  it('trusts the Consumer Arbitration Board t = 1: its credential, at its CredentialList service, is from an anchor for arbitration', async () => {
    const statusChecker = createStatusChecker({ provider: assistant.actor.provider, chainId: world.deployment.network.chainId })
    const arbiterTrust = webOfTrustArbiterTrust(assistant.actor, { web: trust, statusChecker })
    const { dids } = world.deployment
    const byDid = await arbiterTrust(dids.arbiter)
    assert.deepEqual([byDid.t, byDid.issuer, byDid.credential], [1, dids.cpa, world.deployment.arbiterCredential.hash])
    // From the address alone, as a ruling record gives it.
    assert.equal((await arbiterTrust(identityAddress(dids.arbiter))).t, 1)
    // Any other actor of the world holds no arbitration credential.
    assert.deepEqual(await arbiterTrust(dids.hotel), { arbiter: identityAddress(dids.hotel), t: 0, reason: 'no arbitration credential listed' })
  })

  it('decides on every agent from its presentation, at the bar of its booking: five accepted, three rivals rejected for the expected reasons', async () => {
    assert.deepEqual(BAR, { [SKILL.flight]: 0.7, [SKILL.hotel]: 0.8, [SKILL.tour]: 0.6, [SKILL.currency]: 0.5 })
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
        const result = await verifyPresentation(assistant.actor, presentation, {
          challenge: nonce,
          skill,
          statusChecker,
          evaluator: trustEvaluator(trust, { threshold: BAR[skill] }),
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
