/**
 * The Web of Trust on a local chain: signed endorsements, revocations, the
 * walk and its caps, the sources, and the trust evaluator of
 * `verifyPresentation`.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  addServiceEndpoint,
  type ChainSetup,
  createPresentation,
  createStatusChecker,
  credentialJwt,
  DidServiceEndorsementSource,
  ENDORSEMENT_LIST_SERVICE_TYPE,
  EndorsementIndex,
  endorsementListDocument,
  ethereumAddressOf,
  fixedListPolicy,
  fundAddress,
  issueEndorsement,
  issueSkillCredential,
  randomNonce,
  REASON,
  setupLocalChain,
  type StatusChecker,
  StatusListIssuer,
  type TrustEvaluator,
  trustEvaluator,
  type TrustPolicy,
  type VerifiableCredential,
  verifyPresentation,
  WebOfTrust,
} from 'trust-aware-agentic-ai'
import { closeActors, createActors, type JsonServer, startJsonServer, tamperJwt, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

const HOTEL = 'hotel-booking'
const TOUR = 'tour-booking'
const DAY = 24 * 3600 * 1000
const daysAgo = (days: number) => new Date(Date.now() - days * DAY)

const NAMES = [
  'nta', 'hr', 'chg', 'ga', 'tb', 'acme', 'sc', 'assistant', 'holder',
  'expired', 'scoped', 'liar', 'latest', 'revoked', 'perSkill', 'ga2', 'rogue',
  'capY', 'capZ', 'capT', 'service', 'hop1', 'hop2', 'hop3', 'hop4',
] as const
type Name = (typeof NAMES)[number]

describe('the Web of Trust on a local chain', { timeout: 180_000 }, () => {
  const data = tempDir('weboftrust')
  let setup: ChainSetup | undefined
  let server: JsonServer
  let a: Record<Name, TestActor>
  let statusChecker: StatusChecker
  const index = new EndorsementIndex()
  const statusLists = new Map<string, StatusListIssuer>()

  const statusList = (actor: TestActor) => {
    let list = statusLists.get(actor.id.did)
    if (!list) {
      list = new StatusListIssuer(actor.actor, actor.id, { chainId: setup!.network.chainId, address: setup!.statusList })
      statusLists.set(actor.id.did, list)
    }
    return list
  }

  /** `endorser` vouches for `subject`, with a status entry; filed in the index unless told otherwise. */
  const endorse = async (
    endorser: TestActor,
    subject: TestActor,
    scope: string[],
    weight: number,
    options: { issued?: Date; expires?: Date; file?: boolean } = {},
  ) => {
    const list = statusList(endorser)
    const credential = await issueEndorsement(endorser.actor, {
      issuer: endorser.id.did,
      subject: subject.id.did,
      scope,
      weight,
      ...(options.issued ? { issuanceDate: options.issued } : {}),
      ...(options.expires ? { expirationDate: options.expires } : {}),
      credentialStatus: list.entry(list.allocateIndex()),
    })
    if (options.file !== false) index.add(credential)
    return credential
  }

  const revoke = (endorser: TestActor, credential: VerifiableCredential) =>
    statusList(endorser).revoke(Number(credential.credentialStatus!.statusListIndex))

  const policy = (extra: Partial<TrustPolicy> = {}): TrustPolicy => ({
    anchors: [{ did: a.nta.id.did, skills: [HOTEL, TOUR] }],
    endorsements: index,
    ...extra,
  })
  const web = (extra: Partial<TrustPolicy> = {}) => new WebOfTrust(a.assistant.actor, policy(extra), { statusChecker })

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.trust })
    server = await startJsonServer()
    a = await createActors(NAMES, data.dir, setup.network)
    for (const name of ['nta', 'hr', 'ga2', 'service'] as const) await fundAddress(setup.deployer, ethereumAddressOf(a[name].id))
    statusChecker = createStatusChecker({ provider: a.assistant.actor.provider, chainId: setup.network.chainId })

    // The graph of the trip planner.
    await endorse(a.nta, a.hr, [HOTEL], 0.9)
    await endorse(a.hr, a.chg, [HOTEL], 0.7)
    await endorse(a.nta, a.ga, [TOUR], 0.9)
    await endorse(a.ga, a.tb, [TOUR], 0.8)
    await endorse(a.nta, a.tb, [TOUR], 0.6)
    await endorse(a.acme, a.sc, [HOTEL], 1)
    await endorse(a.sc, a.acme, [HOTEL], 1)
  })

  after(async () => {
    if (a) await closeActors(a)
    await server?.close()
    await setup?.stop()
    data.cleanup()
  })

  it('scores the issuers of the trip planner with their paths', async () => {
    const trust = web()
    const scores = Object.fromEntries(
      await Promise.all(
        ([['hr', HOTEL], ['chg', HOTEL], ['ga', TOUR], ['tb', TOUR], ['acme', HOTEL], ['sc', HOTEL], ['nta', HOTEL]] as const).map(
          async ([name, skill]) => [name, (await trust.scoreIssuer(a[name].id.did, skill)).score],
        ),
      ),
    )
    assert.deepEqual(scores, { hr: 0.9, chg: 0.63, ga: 0.9, tb: 0.888, acme: 0, sc: 0, nta: 1 })

    const tb = await trust.scoreIssuer(a.tb.id.did, TOUR)
    assert.deepEqual(tb.paths, [
      { issuers: [a.nta.id.did, a.ga.id.did, a.tb.id.did], weights: [0.9, 0.8], score: 0.72 },
      { issuers: [a.nta.id.did, a.tb.id.did], weights: [0.6], score: 0.6 },
    ])
    assert.deepEqual(tb.ignored, [])
    assert.deepEqual(tb.truncated, [])
    assert.equal((await trust.scoreIssuer(a.nta.id.did, TOUR)).anchor, true)
  })

  it('ignores an expired endorsement', async () => {
    await endorse(a.nta, a.expired, [HOTEL], 0.9, { issued: daysAgo(2), expires: daysAgo(1) })
    const result = await web().scoreIssuer(a.expired.id.did, HOTEL)
    assert.equal(result.score, 0)
    assert.deepEqual(result.ignored.map((i) => i.reason), ['expired endorsement'])
  })

  it('ignores an endorsement for other skills', async () => {
    await endorse(a.nta, a.scoped, ['flight-booking'], 0.9)
    const result = await web().scoreIssuer(a.scoped.id.did, HOTEL)
    assert.equal(result.score, 0)
    assert.deepEqual(result.ignored.map((i) => i.reason), [`scope does not cover ${HOTEL}`])
  })

  it('ignores a tampered endorsement, and one an index files under the wrong issuer', async () => {
    const genuine = await endorse(a.nta, a.liar, [HOTEL], 0.5, { file: false })
    const tampered = tamperJwt(credentialJwt(genuine), (payload) => {
      payload.vc.credentialSubject.weight = 1
    })
    const ofTheRegistry = await endorse(a.nta, a.hr, [HOTEL], 0.95, { file: false })
    index.addFor(a.liar.id.did, tampered).addFor(a.liar.id.did, ofTheRegistry)
    const result = await web().scoreIssuer(a.liar.id.did, HOTEL)
    assert.equal(result.score, 0)
    assert.deepEqual(result.ignored.map((i) => i.reason), ['invalid endorsement signature', `endorses ${a.hr.id.did}, not this issuer`])
  })

  it('counts one edge per endorser: its most recent endorsement', async () => {
    await endorse(a.nta, a.latest, [HOTEL], 0.5, { issued: daysAgo(2) })
    await endorse(a.nta, a.latest, [HOTEL], 0.9, { issued: daysAgo(1) })
    const result = await web().scoreIssuer(a.latest.id.did, HOTEL)
    assert.equal(result.score, 0.9, 'not 1 − 0.5 × 0.1')
    assert.equal(result.edges.length, 1)
    assert.deepEqual(result.ignored.map((i) => i.reason), ['superseded by a more recent endorsement'])
  })

  it('does not bring back an older endorsement when the most recent one is revoked', async () => {
    await endorse(a.nta, a.revoked, [HOTEL], 0.5, { issued: daysAgo(2) })
    const newer = await endorse(a.nta, a.revoked, [HOTEL], 0.9, { issued: daysAgo(1) })
    assert.equal((await web().scoreIssuer(a.revoked.id.did, HOTEL)).score, 0.9)
    await revoke(a.nta, newer)
    const result = await web().scoreIssuer(a.revoked.id.did, HOTEL)
    assert.equal(result.score, 0)
    assert.deepEqual(result.ignored.map((i) => i.reason).sort(), ['revoked endorsement', 'superseded by a more recent endorsement'])
  })

  it('supersedes per skill: a newer endorsement for fewer skills leaves the older one in force for the others', async () => {
    await endorse(a.nta, a.perSkill, [HOTEL, TOUR], 0.8, { issued: daysAgo(2) })
    await endorse(a.nta, a.perSkill, [HOTEL], 0.9, { issued: daysAgo(1) })
    const trust = web()
    assert.equal((await trust.scoreIssuer(a.perSkill.id.did, HOTEL)).score, 0.9)
    assert.equal((await trust.scoreIssuer(a.perSkill.id.did, TOUR)).score, 0.8)
  })

  it('bounds what a compromised issuer can give, and takes it all back when its own endorsement is revoked', async () => {
    const toGuides = await endorse(a.nta, a.ga2, [TOUR], 0.9)
    await endorse(a.ga2, a.rogue, [TOUR], 1)
    assert.equal((await web().scoreIssuer(a.rogue.id.did, TOUR)).score, 0.9)
    await revoke(a.nta, toGuides)
    const trust = web()
    assert.equal((await trust.scoreIssuer(a.rogue.id.did, TOUR)).score, 0)
    assert.equal((await trust.scoreIssuer(a.ga2.id.did, TOUR)).score, 0)
  })

  it('reads at most a capped number of endorsements per issuer', async () => {
    const valid = await endorse(a.nta, a.capY, [HOTEL], 0.9, { file: false })
    for (let i = 0; i < 60; i++) {
      index.addFor(a.capY.id.did, tamperJwt(credentialJwt(valid), (payload) => (payload.vc.credentialSubject.weight = (i + 1) / 100)))
    }
    index.addFor(a.capY.id.did, valid)
    const capped = await web().scoreIssuer(a.capY.id.did, HOTEL)
    assert.equal(capped.score, 0)
    assert.deepEqual(capped.truncated, [`read 50 of the 61 endorsements of ${a.capY.id.did}`])
    const wider = await web({ limits: { maxEndorsementsPerIssuer: 100 } }).scoreIssuer(a.capY.id.did, HOTEL)
    assert.equal(wider.score, 0.9)
  })

  it('reads the lists of a capped number of issuers', async () => {
    await endorse(a.nta, a.capZ, [HOTEL], 0.9)
    await endorse(a.capZ, a.capT, [HOTEL], 0.9)
    const capped = await web({ limits: { maxIssuersVisited: 1 } }).scoreIssuer(a.capT.id.did, HOTEL)
    assert.equal(capped.score, 0)
    assert.deepEqual(capped.truncated, ['stopped after reading the endorsements of 1 issuers'])
    assert.equal((await web().scoreIssuer(a.capT.id.did, HOTEL)).score, 0.81)
  })

  it('walks at most three endorsements away from the anchors', async () => {
    await endorse(a.nta, a.hop1, [HOTEL], 1)
    await endorse(a.hop1, a.hop2, [HOTEL], 1)
    await endorse(a.hop2, a.hop3, [HOTEL], 0.9)
    await endorse(a.hop3, a.hop4, [HOTEL], 0.9)
    assert.equal((await web().scoreIssuer(a.hop3.id.did, HOTEL)).score, 0.9)
    const tooFar = await web().scoreIssuer(a.hop4.id.did, HOTEL)
    assert.equal(tooFar.score, 0)
    assert.equal(tooFar.visited, 3, 'the lists of hop4, hop3 and hop2: hop1 would be the fourth endorsement away')
    assert.equal((await web({ maxHops: 4 }).scoreIssuer(a.hop4.id.did, HOTEL)).score, 0.81)
  })

  it('trusts only the anchors with a fixed list', async () => {
    const fixed = new WebOfTrust(a.assistant.actor, fixedListPolicy([{ did: a.nta.id.did, skills: [HOTEL] }]), { statusChecker })
    assert.equal((await fixed.scoreIssuer(a.nta.id.did, HOTEL)).score, 1)
    assert.equal((await fixed.scoreIssuer(a.hr.id.did, HOTEL)).score, 0)
    assert.equal((await fixed.scoreIssuer(a.nta.id.did, TOUR)).score, 0)
  })

  it("reads an issuer's list at the EndorsementList service of its DID document, within limits", async () => {
    const endorsement = await endorse(a.nta, a.service, [HOTEL], 0.9, { file: false })
    const url = server.set('/service/endorsements.json', endorsementListDocument(a.service.id.did, [endorsement]))
    const missing = `${server.baseUrl}/service/missing.json`
    for (const [suffix, serviceEndpoint] of [['list', url], ['missing', missing]] as const) {
      await addServiceEndpoint(a.service.actor, a.service.id.did, {
        id: `${a.service.id.did}#endorsements-${suffix}`,
        type: ENDORSEMENT_LIST_SERVICE_TYPE,
        serviceEndpoint,
      })
    }
    const withService = (options = {}) =>
      new WebOfTrust(a.assistant.actor, policy({ endorsements: new DidServiceEndorsementSource(a.assistant.actor, options) }), { statusChecker })

    const result = await withService().scoreIssuer(a.service.id.did, HOTEL)
    assert.equal(result.score, 0.9)
    assert.deepEqual(result.problems, [`${a.service.id.did}: endorsement list ${missing} unavailable: HTTP 404`])
    const tooLarge = await withService({ maxBytes: 100 }).scoreIssuer(a.service.id.did, HOTEL)
    assert.equal(tooLarge.score, 0)
    assert.match(tooLarge.problems[0]!, /larger than 100 bytes/)
  })

  describe('the trust evaluator of verifyPresentation', () => {
    const challenge = () => randomNonce()
    const presentation = async (credential: VerifiableCredential, nonce: string) =>
      createPresentation(a.holder.actor, { holder: a.holder.id.did, credentials: [credential], challenge: nonce, verifier: a.assistant.id.did })
    const skillCredential = async (issuer: TestActor, skill: string, revoked = false) => {
      const list = statusList(issuer)
      const credential = await issueSkillCredential(issuer.actor, {
        issuer: issuer.id.did,
        subject: a.holder.id.did,
        skill,
        credentialStatus: list.entry(list.allocateIndex()),
      })
      if (revoked) await revoke(issuer, credential)
      return credential
    }
    const verify = async (credential: VerifiableCredential, skill: string, evaluator: TrustEvaluator) => {
      const nonce = challenge()
      return verifyPresentation(a.assistant.actor, await presentation(credential, nonce), { challenge: nonce, skill, statusChecker, evaluator })
    }

    it('accepts an agent whose issuer scores at least the threshold, with the score and its paths', async () => {
      const result = await verify(await skillCredential(a.tb, TOUR), TOUR, trustEvaluator(web(), { threshold: 0.7 }))
      assert.equal(result.ok, true, result.reason)
      assert.equal(result.details?.score, 0.888)
      assert.equal(result.details?.threshold, 0.7)
      assert.equal((result.details?.paths as unknown[]).length, 2)
    })

    it('rejects a score below the threshold, and an issuer without a trust path', async () => {
      const tb = await skillCredential(a.tb, TOUR)
      assert.equal((await verify(tb, TOUR, trustEvaluator(web(), { threshold: 0.9 }))).reason, REASON.belowThreshold)
      const acme = await skillCredential(a.acme, HOTEL)
      const noPath = await verify(acme, HOTEL, trustEvaluator(web(), { threshold: 0.7 }))
      assert.equal(noPath.reason, REASON.noTrustPath)
      assert.equal(noPath.details?.score, 0)
    })

    it('applies the rulings against the agent once, to the issuer score, and reads none for an issuer without a path', async () => {
      const ruling = { rulingHash: `0x${'ab'.repeat(32)}`, arbiter: a.service.id.did, t: 1, factor: 0.5, publishedAt: Date.now() - DAY }
      const asked: string[] = []
      const rulings = async (agent: string, skill: string) => {
        asked.push(`${agent} ${skill}`)
        return { factor: 0.5, counted: [ruling], ignored: [] }
      }
      const result = await verify(await skillCredential(a.tb, TOUR), TOUR, trustEvaluator(web(), { threshold: 0.7, rulings }))
      assert.equal(result.reason, REASON.belowThreshold)
      assert.equal(result.details?.issuerScore, 0.888)
      assert.deepEqual(result.details?.rulings, [{ rulingHash: ruling.rulingHash, arbiter: ruling.arbiter, t: 1, factor: 0.5 }])
      assert.equal(result.details?.score, 0.444)
      assert.deepEqual(asked, [`${a.holder.id.did} ${TOUR}`])
      const noPath = await verify(await skillCredential(a.acme, HOTEL), HOTEL, trustEvaluator(web(), { threshold: 0.7, rulings }))
      assert.equal(noPath.reason, REASON.noTrustPath)
      assert.equal(asked.length, 1)
    })

    it('rejects a revoked credential before its issuer is scored', async () => {
      let evaluated = false
      const evaluator: TrustEvaluator = async () => {
        evaluated = true
        return { ok: true, reason: REASON.accepted }
      }
      const result = await verify(await skillCredential(a.hr, HOTEL, true), HOTEL, evaluator)
      assert.equal(result.reason, REASON.revoked)
      assert.equal(evaluated, false)
    })
  })
})
