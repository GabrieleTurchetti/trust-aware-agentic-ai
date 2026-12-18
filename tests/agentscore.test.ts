/**
 * The agent score with rulings, on a local chain: agent score = issuer score
 * × Π(1 − W_AGENT·t), over the rulings of the RulingRegistry at fault, not
 * revoked and at most 365 days old, t being the verifier's trust in the
 * ruling's arbiter: its Web of Trust score, for `arbitration`, of the issuer
 * of the credential listed at the arbiter's `CredentialList` service.
 *
 * The verifier's anchors: the National Tourism Agency for hotels, the
 * Consumer Protection Authority for arbitration. The Hotel Registry (0.9)
 * certifies the hotels; the Consumer Arbitration Board holds an arbitration
 * credential from the Authority (t = 1), the Mediation Panel one from a
 * Mediators' Guild the Authority endorses with 0.6 (t = 0.6).
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { randomBytes } from 'node:crypto'
import {
  addServiceEndpoint,
  ARBITRATION_SKILL,
  type ChainSetup,
  createPresentation,
  createStatusChecker,
  CREDENTIAL_LIST_SERVICE_TYPE,
  credentialJwt,
  credentialListDocument,
  ethereumAddressOf,
  fundAddress,
  issueEndorsement,
  issueSkillCredential,
  EndorsementIndex,
  jwtHash,
  newTaskSalt,
  publishRuling,
  randomNonce,
  randomTaskId,
  REASON,
  readRuling,
  registryRulingSource,
  revokeRuling,
  RULING_WINDOW_MS,
  type RulingRegistryLocation,
  rulingHashOf,
  rulingsForIssuer,
  setupLocalChain,
  type StatusChecker,
  StatusListIssuer,
  taskCommitment,
  type TrustEvaluation,
  trustEvaluator,
  type VerifiableCredential,
  verifyPresentation,
  WebOfTrust,
  webOfTrustArbiterTrust,
} from 'trust-aware-agentic-ai'
import { closeActors, createActors, type JsonServer, startJsonServer, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

const HOTEL = 'hotel-booking'
const DAY = 24 * 3600 * 1000

const NAMES = [
  'assistant', 'nta', 'hr', 'cpa', 'guild', 'nowhere',
  'board', 'panel', 'rogue', 'selfmade', 'lapsed', 'struckOff', 'borrower', 'offSkill',
  'hotel', 'hotel2', 'twice', 'cleared', 'old', 'unknown', 'revocable', 'sibling', 'presenter',
] as const
type Name = (typeof NAMES)[number]
/** Arbiters, who publish rulings and a CredentialList service: they need ETH. */
const ARBITERS = ['board', 'panel', 'rogue', 'selfmade', 'lapsed', 'struckOff', 'borrower', 'offSkill'] as const
type Arbiter = (typeof ARBITERS)[number]

/** A JWT-shaped string: its keccak256 is the ruling hash. */
const fakeJwt = () => `eyJhbGciOiJFUzI1NksifQ.${randomBytes(24).toString('base64url')}.${randomBytes(32).toString('base64url')}`

describe('the agent score with rulings, on a local chain', { timeout: 180_000 }, () => {
  const data = tempDir('agentscore')
  let setup: ChainSetup | undefined
  let server: JsonServer
  let a: Record<Name, TestActor>
  let location: RulingRegistryLocation
  let statusChecker: StatusChecker
  let cpaList: StatusListIssuer
  const index = new EndorsementIndex()
  const address = (name: Name) => ethereumAddressOf(a[name].id)

  /** The assistant's Web of Trust: a fresh one, as at the start of a task. */
  const web = () =>
    new WebOfTrust(
      a.assistant.actor,
      {
        anchors: [
          { did: a.nta.id.did, skills: [HOTEL] },
          { did: a.cpa.id.did, skills: [ARBITRATION_SKILL] },
        ],
        endorsements: index,
      },
      { statusChecker },
    )
  const arbiterTrust = (options: { web?: WebOfTrust } = {}) =>
    webOfTrustArbiterTrust(a.assistant.actor, { web: options.web ?? web(), statusChecker })
  const rulings = (options: { now?: () => number } = {}) =>
    registryRulingSource({ provider: a.assistant.actor.provider, location, arbiterTrust: arbiterTrust(), ...options })

  /** The assistant's decision on an agent certified by the Hotel Registry, against the bar. */
  const decide = (agent: Name, bar = 0.6, options: { now?: () => number } = {}): Promise<TrustEvaluation> => {
    const credential = {} as VerifiableCredential
    return trustEvaluator(web(), { threshold: bar, rulings: rulings(options) })({ holder: a[agent].id.did, issuer: a.hr.id.did, skill: HOTEL, credential })
  }

  /** `arbiter` rules about `agent`, certified by the Hotel Registry. */
  const rule = async (arbiter: Arbiter, agent: Name, agentAtFault = true) => {
    const rulingHash = rulingHashOf(fakeJwt())
    const tx = await publishRuling(a[arbiter].actor, a[arbiter].id, location, {
      agent: a[agent].id.did,
      issuer: a.hr.id.did,
      skill: HOTEL,
      task: taskCommitment(randomTaskId(), newTaskSalt()),
      rulingHash,
      agentAtFault,
    })
    const record = await readRuling(a.assistant.actor.provider, location, rulingHash)
    return { rulingHash, tx, publishedAt: record!.timestamp * 1000 }
  }

  /** Publishes the arbiter's credentials at the CredentialList service of its DID document. */
  const list = async (arbiter: Arbiter, credentials: VerifiableCredential[]) => {
    const url = server.set(`/arbiters/${arbiter}/credentials.json`, credentialListDocument(a[arbiter].id.did, credentials))
    await addServiceEndpoint(a[arbiter].actor, a[arbiter].id.did, {
      id: `${a[arbiter].id.did}#credentials`,
      type: CREDENTIAL_LIST_SERVICE_TYPE,
      serviceEndpoint: url,
    })
  }

  /** An arbitration credential for `subject`, from `issuer`. */
  const arbitration = (issuer: Name, subject: Name, extra: { skill?: string; expires?: Date; status?: boolean } = {}) =>
    issueSkillCredential(a[issuer].actor, {
      issuer: a[issuer].id.did,
      subject: a[subject].id.did,
      skill: extra.skill ?? ARBITRATION_SKILL,
      ...(extra.expires ? { issuanceDate: new Date(extra.expires.getTime() - 30 * DAY), expirationDate: extra.expires } : {}),
      ...(extra.status ? { credentialStatus: cpaList.entry(cpaList.allocateIndex()) } : {}),
    })

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.agentScore })
    server = await startJsonServer()
    a = await createActors(NAMES, data.dir, setup.network)
    for (const name of [...ARBITERS, 'cpa'] as const) await fundAddress(setup.deployer, ethereumAddressOf(a[name].id))
    location = { chainId: setup.network.chainId, address: setup.rulingRegistry }
    statusChecker = createStatusChecker({ provider: a.assistant.actor.provider, chainId: setup.network.chainId })
    cpaList = new StatusListIssuer(a.cpa.actor, a.cpa.id, { chainId: setup.network.chainId, address: setup.statusList })

    // The Web of Trust: hotels and arbitration.
    const endorse = (endorser: Name, subject: Name, skill: string, weight: number) =>
      issueEndorsement(a[endorser].actor, { issuer: a[endorser].id.did, subject: a[subject].id.did, scope: [skill], weight })
    index.add(await endorse('nta', 'hr', HOTEL, 0.9), await endorse('cpa', 'guild', ARBITRATION_SKILL, 0.6))

    // The arbiters' credentials, each at the CredentialList service of its DID document.
    await list('board', [await arbitration('cpa', 'board')])
    await list('panel', [await arbitration('guild', 'panel')])
    await list('selfmade', [await arbitration('nowhere', 'selfmade')])
    await list('lapsed', [await arbitration('cpa', 'lapsed', { expires: new Date(Date.now() - DAY) })])
    const struckOff = await arbitration('cpa', 'struckOff', { status: true })
    await cpaList.revoke(Number(struckOff.credentialStatus!.statusListIndex))
    await list('struckOff', [struckOff])
    await list('borrower', [await arbitration('cpa', 'board')])
    await list('offSkill', [await arbitration('cpa', 'offSkill', { skill: HOTEL })])
  })

  after(async () => {
    if (a) await closeActors(a)
    await server?.close()
    await setup?.stop()
    data.cleanup()
  })

  describe('the trust in an arbiter', () => {
    it('is the score, for arbitration, of the issuer of its credential: 1 from an anchor, 0.6 one endorsement away', async () => {
      const trust = arbiterTrust()
      const board = await trust(address('board'))
      assert.deepEqual(board, { arbiter: address('board'), t: 1, issuer: a.cpa.id.did, credential: board.credential })
      assert.equal((await trust(a.panel.id.did)).t, 0.6, 'a DID works as well as an address')
    })

    it('is 0 without a valid arbitration credential of its own, or without a path to its issuer', async () => {
      const trust = arbiterTrust()
      const t = async (arbiter: Arbiter) => {
        const result = await trust(address(arbiter))
        assert.equal(result.t, 0, arbiter)
        return result.reason
      }
      assert.equal(await t('rogue'), 'no arbitration credential listed')
      assert.match((await t('selfmade'))!, /has no trust path for arbitration/)
      assert.match((await t('lapsed'))!, new RegExp(REASON.credentialExpired))
      assert.match((await t('struckOff'))!, new RegExp(REASON.revoked))
      assert.match((await t('borrower'))!, /about another identity/)
      assert.equal(await t('offSkill'), 'no arbitration credential listed')
    })
  })

  describe('the agent score', () => {
    it('is 0.90 × (1 − 0.5 × 1) = 0.45 after a ruling at fault by a fully trusted arbiter, with the decision record', async () => {
      assert.equal((await decide('hotel')).score, 0.9)
      const { rulingHash } = await rule('board', 'hotel')
      const decision = await decide('hotel')
      assert.equal(decision.ok, false)
      assert.equal(decision.reason, REASON.belowThreshold)
      assert.equal(decision.score, 0.45)
      assert.equal(decision.details?.issuerScore, 0.9)
      assert.deepEqual(decision.details?.rulings, [{ rulingHash, arbiter: address('board'), t: 1, factor: 0.5 }])
      assert.equal(decision.details?.score, 0.45)
    })

    it('is 0.90 × (1 − 0.5 × 0.6) = 0.63 when the arbiter is trusted 0.6', async () => {
      const { rulingHash } = await rule('panel', 'hotel2')
      const decision = await decide('hotel2')
      assert.equal(decision.score, 0.63)
      assert.deepEqual(decision.details?.rulings, [{ rulingHash, arbiter: address('panel'), t: 0.6, factor: 0.7 }])
    })

    it('multiplies the factors of several rulings: 0.90 × 0.5 × 0.5 = 0.225', async () => {
      await rule('board', 'twice')
      await rule('board', 'twice')
      const decision = await decide('twice', 0.5)
      assert.equal(decision.score, 0.225)
      assert.equal((decision.details?.rulings as unknown[]).length, 2)
    })

    it('ignores the rulings that did not find the agent at fault, and the revoked ones', async () => {
      const notAtFault = await rule('board', 'cleared', false)
      const revoked = await rule('board', 'cleared')
      await revokeRuling(a.board.actor, a.board.id, location, revoked.rulingHash)
      const decision = await decide('cleared')
      assert.equal(decision.score, 0.9)
      assert.deepEqual(decision.details?.rulings, [])
      assert.deepEqual(decision.details?.ignoredRulings, [
        { rulingHash: notAtFault.rulingHash, arbiter: address('board'), reason: 'the agent was not at fault' },
        { rulingHash: revoked.rulingHash, arbiter: address('board'), reason: 'revoked by its arbiter' },
      ])
    })

    it('counts a ruling for 365 days from its publication, the validity of a skill credential', async () => {
      const { publishedAt } = await rule('board', 'old')
      assert.equal(RULING_WINDOW_MS, 365 * DAY)
      assert.equal((await decide('old', 0.6, { now: () => publishedAt + RULING_WINDOW_MS })).score, 0.45, 'on the last day')
      const later = await decide('old', 0.6, { now: () => publishedAt + RULING_WINDOW_MS + 1000 })
      assert.equal(later.score, 0.9)
      assert.deepEqual((later.details?.ignoredRulings as Array<{ reason: string }>).map((r) => r.reason), ['published more than 365 days ago'])
    })

    it('does not change for a ruling whose arbiter it cannot trust (t = 0), and says why', async () => {
      const unknown = await rule('rogue', 'unknown')
      const selfmade = await rule('selfmade', 'unknown')
      const decision = await decide('unknown')
      assert.equal(decision.score, 0.9)
      const counted = decision.details?.rulings as Array<{ rulingHash: string; t: number; factor: number; reason?: string }>
      assert.deepEqual(counted.map(({ rulingHash, t, factor }) => [rulingHash, t, factor]), [
        [unknown.rulingHash, 0, 1],
        [selfmade.rulingHash, 0, 1],
      ])
      assert.equal(counted[0]!.reason, 'no arbitration credential listed')
      assert.match(counted[1]!.reason!, /has no trust path for arbitration/)
    })

    it('reads the registry at every decision: a ruling counts from the next decision, and stops counting once revoked', async () => {
      const source = rulings()
      assert.equal((await source(a.revocable.id.did, HOTEL)).factor, 1)
      const { rulingHash } = await rule('board', 'revocable')
      assert.equal((await source(a.revocable.id.did, HOTEL)).factor, 0.5)
      await revokeRuling(a.board.actor, a.board.id, location, rulingHash)
      assert.equal((await source(a.revocable.id.did, HOTEL)).factor, 1)
    })

    it("never lowers the issuer's score, nor the scores of its other agents; the issuer's rulings are for reporting", async () => {
      const trust = web()
      assert.equal((await trust.scoreIssuer(a.hr.id.did, HOTEL)).score, 0.9)
      assert.equal((await decide('sibling')).score, 0.9)
      const reported = await rulingsForIssuer(a.assistant.actor.provider, location, { issuer: a.hr.id.did, skill: HOTEL })
      assert.ok(reported.length >= 5)
      assert.ok(reported.every((r) => r.issuer === address('hr')))
    })

    it('decides in verifyPresentation: the agent is rejected and the details carry the decision record', async () => {
      const credential = await issueSkillCredential(a.hr.actor, { issuer: a.hr.id.did, subject: a.presenter.id.did, skill: HOTEL })
      const verify = async () => {
        const challenge = randomNonce()
        const presentation = await createPresentation(a.presenter.actor, {
          holder: a.presenter.id.did,
          credentials: [credential],
          challenge,
          verifier: a.assistant.id.did,
        })
        return verifyPresentation(a.assistant.actor, presentation, {
          challenge,
          skill: HOTEL,
          evaluator: trustEvaluator(web(), { threshold: 0.6, rulings: rulings() }),
        })
      }
      assert.equal((await verify()).ok, true)
      const { rulingHash } = await rule('board', 'presenter')
      const result = await verify()
      assert.equal(result.reason, REASON.belowThreshold)
      assert.equal(result.details?.credential, jwtHash(credentialJwt(credential)))
      assert.deepEqual(
        [result.details?.issuerScore, result.details?.rulings, result.details?.score],
        [0.9, [{ rulingHash, arbiter: address('board'), t: 1, factor: 0.5 }], 0.45],
      )
    })
  })
})
