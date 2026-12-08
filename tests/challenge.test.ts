import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import {
  answerChallenge,
  type ChainSetup,
  createChallenge,
  createStatusChecker,
  DEFAULT_NONCE_TTL_MS,
  ethereumAddressOf,
  fundAddress,
  issueSkillCredential,
  NonceStore,
  newSalt,
  parseSsiMessage,
  randomTaskId,
  readRecord,
  saltedHash,
  signReceipt,
  REASON,
  setupLocalChain,
  signTaskRequest,
  StatusListIssuer,
  type VerifiableCredential,
  verifyChallengeResponse,
  type VerifyChallengeResponseOptions,
  verifyTaskRequest,
} from 'trust-aware-agentic-ai'
import { closeActors, createActors, FLIGHT_SKILL, jwtPayload, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

describe('NonceStore', () => {
  it('accepts a nonce once, from the DID it was issued to, before it expires', () => {
    let now = 1_000
    const nonces = new NonceStore({ ttlMs: 100, now: () => now })
    const a = nonces.issue('did:a')
    assert.equal(nonces.consume(a, 'did:b'), 'peer')
    assert.equal(nonces.consume(a, 'did:a'), 'ok')
    assert.equal(nonces.consume(a, 'did:a'), 'used')
    assert.equal(nonces.consume('never-issued', 'did:a'), 'unknown')
    const b = nonces.issue('did:a')
    now += 100
    assert.equal(nonces.consume(b, 'did:a'), 'expired')
    now += 1_000
    nonces.issue('did:a')
    assert.equal(nonces.size, 1, 'old nonces are forgotten')
  })

  it('issues unpredictable nonces', () => {
    const nonces = new NonceStore()
    assert.notEqual(nonces.issue('did:a'), nonces.issue('did:a'))
  })

  it('lets a nonce live one minute by default', () => {
    assert.equal(DEFAULT_NONCE_TTL_MS, 60_000)
    let now = 0
    const nonces = new NonceStore({ now: () => now })
    const fresh = nonces.issue('did:a')
    const stale = nonces.issue('did:a')
    now = DEFAULT_NONCE_TTL_MS - 1
    assert.equal(nonces.consume(fresh, 'did:a'), 'ok')
    now = DEFAULT_NONCE_TTL_MS
    assert.equal(nonces.consume(stale, 'did:a'), 'expired')
  })
})

describe('parseSsiMessage', () => {
  it('reads the four messages and nothing else', () => {
    assert.deepEqual(parseSsiMessage({ type: 'challenge', did: 'did:a', nonce: 'n', extra: 1 }), { type: 'challenge', did: 'did:a', nonce: 'n' })
    assert.equal(parseSsiMessage({ type: 'task-request', request: 'a.b.c', salt: 's' })?.type, 'task-request')
    assert.equal(parseSsiMessage({ type: 'task-request', request: 'a.b.c' }), undefined, 'a request comes with the salt of its hash')
    assert.equal(parseSsiMessage({ type: 'task-request', request: 'a.b.c', salt: 's', delegations: [1] }), undefined)
    assert.deepEqual(parseSsiMessage({ type: 'task-response', did: 'did:s', nonce: 'm2', response: 'r', receipt: 'c', salt: 's', other: 1 }), {
      type: 'task-response',
      did: 'did:s',
      nonce: 'm2',
      receipt: 'c',
      response: 'r',
      salt: 's',
    })
    assert.deepEqual(parseSsiMessage({ type: 'close', did: 'did:c', taskId: 't', receipts: ['r'] }), { type: 'close', did: 'did:c', taskId: 't', receipts: ['r'] })
    assert.equal(parseSsiMessage({ type: 'close', taskId: 't', receipts: ['r'] }), undefined)
    const root = `0x${'ab'.repeat(32)}`
    assert.equal(parseSsiMessage({ type: 'cosign-request', taskId: 't', root, size: 3, leaf: 'l', index: 1, path: [root] })?.type, 'cosign-request')
    assert.equal(parseSsiMessage({ type: 'cosign-request', taskId: 't', root, size: 3, leaf: 'l', index: 1, path: ['0x12'] }), undefined)
    assert.equal(parseSsiMessage({ type: 'cosignature', did: 'did:s', cosignature: 'jws' })?.type, 'cosignature')
    assert.equal(parseSsiMessage({ type: 'cosign-refusal', did: 'did:s', reason: 'no' })?.type, 'cosign-refusal')
    assert.equal(parseSsiMessage({ type: 'subtree-root', did: 'did:s', leaf: 'jws' })?.type, 'subtree-root')
    assert.deepEqual(parseSsiMessage({ type: 'task-response', did: 'did:s', nonce: 'm2' }), { type: 'task-response', did: 'did:s', nonce: 'm2' })
    assert.equal(parseSsiMessage({ type: 'task-response', did: 'did:s' }), undefined)
    assert.equal(parseSsiMessage({ type: 'challenge-response', did: 'did:a', presentation: 'jwt' }), undefined)
    assert.equal(parseSsiMessage({ type: 'challenge', did: 42, nonce: 'n' }), undefined)
    assert.equal(parseSsiMessage({ type: 'other' }), undefined)
    assert.equal(parseSsiMessage(null), undefined)
  })
})

describe('challenge and signed task requests', { timeout: 120_000 }, () => {
  const data = tempDir('challenge')
  let setup: ChainSetup | undefined
  let caa: TestActor, ita: TestActor, airlineB: TestActor, booking: TestActor, stranger: TestActor
  let itaCredential: VerifiableCredential, airlineBCredential: VerifiableCredential, strangerCredential: VerifiableCredential
  let policy: Omit<VerifyChallengeResponseOptions, 'challenge' | 'did'>
  const itaNonces = new NonceStore()

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.challenge })
    ;({ caa, ita, airlineB, booking, stranger } = await createActors(
      ['caa', 'ita', 'airlineB', 'booking', 'stranger'],
      data.dir,
      setup.network,
    ))
    await fundAddress(setup.deployer, ethereumAddressOf(caa.id))
    const statusList = new StatusListIssuer(caa.actor, caa.id, { chainId: setup.network.chainId, address: setup.statusList })
    const issue = (subject: string) =>
      issueSkillCredential(caa.actor, {
        issuer: caa.id.did,
        subject,
        skill: FLIGHT_SKILL,
        credentialStatus: statusList.entry(statusList.allocateIndex()),
      })
    itaCredential = await issue(ita.id.did)
    airlineBCredential = await issue(airlineB.id.did)
    strangerCredential = await issue(stranger.id.did)
    await statusList.revoke(Number(airlineBCredential.credentialStatus!.statusListIndex))
    policy = {
      skill: FLIGHT_SKILL,
      trustedIssuers: [caa.id.did],
      statusChecker: createStatusChecker({ provider: booking.actor.provider, chainId: setup.network.chainId }),
    }
  })

  after(async () => {
    await closeActors({ caa, ita, airlineB, booking, stranger })
    await setup?.stop()
    data.cleanup()
  })

  /** Booking challenges `server`, which answers with `credentials`. */
  const challengeServer = async (server: TestActor, credentials: VerifiableCredential[], nonces = new NonceStore()) => {
    const challenge = createChallenge(booking.id.did)
    const response = await answerChallenge(server.actor, server.id, challenge, { credentials, nonces })
    return { challenge, response }
  }

  it('the server presents its credential over the client nonce, addressed to the client, with a nonce of its own', async () => {
    const { challenge, response } = await challengeServer(ita, [itaCredential], itaNonces)
    const vp = jwtPayload(response.presentation)
    assert.equal(vp.nonce, challenge.nonce)
    assert.deepEqual(vp.aud, [booking.id.did])
    assert.equal(vp.iss, ita.id.did)
    assert.equal(response.did, ita.id.did)
    assert.notEqual(response.nonce, challenge.nonce)

    const result = await verifyChallengeResponse(booking.actor, response, { ...policy, challenge, did: ita.id.did })
    assert.equal(result.ok, true, result.reason)
    assert.equal(result.serverNonce, response.nonce)
    assert.equal(result.details?.issuer, caa.id.did)
  })

  it('rejects a presentation replayed in answer to a new challenge', async () => {
    const { response } = await challengeServer(ita, [itaCredential])
    const result = await verifyChallengeResponse(booking.actor, response, { ...policy, challenge: createChallenge(booking.id.did), did: ita.id.did })
    assert.equal(result.reason, REASON.challenge)
    assert.equal(result.serverNonce, undefined)
  })

  it('rejects a presentation by another agent than the one being verified', async () => {
    // A valid presentation of a valid credential, but by another DID than ITA's.
    const { challenge, response } = await challengeServer(stranger, [strangerCredential])
    assert.equal((await verifyChallengeResponse(booking.actor, response, { ...policy, challenge, did: ita.id.did })).reason, REASON.holder)
    const relabelled = { ...response, did: ita.id.did }
    assert.equal((await verifyChallengeResponse(booking.actor, relabelled, { ...policy, challenge, did: ita.id.did })).reason, REASON.holder)
  })

  it('rejects a revoked credential and an untrusted issuer', async () => {
    const revoked = await challengeServer(airlineB, [airlineBCredential])
    assert.equal(
      (await verifyChallengeResponse(booking.actor, revoked.response, { ...policy, challenge: revoked.challenge, did: airlineB.id.did })).reason,
      REASON.revoked,
    )
    const valid = await challengeServer(ita, [itaCredential])
    const untrusted = await verifyChallengeResponse(booking.actor, valid.response, {
      ...policy,
      trustedIssuers: [stranger.id.did],
      challenge: valid.challenge,
      did: ita.id.did,
    })
    assert.equal(untrusted.reason, REASON.issuer)
  })

  it("rejects an answer that arrives after the client's nonce expired", async () => {
    const { challenge, response } = await challengeServer(ita, [itaCredential])
    const issuedAt = 1_000_000
    const late = await verifyChallengeResponse(booking.actor, response, {
      ...policy,
      challenge,
      did: ita.id.did,
      issuedAt,
      maxAgeMs: 5_000,
      now: () => issuedAt + 5_001,
    })
    assert.equal(late.reason, REASON.nonceExpired)
    assert.equal(late.serverNonce, undefined)
    const inTime = await verifyChallengeResponse(booking.actor, response, {
      ...policy,
      challenge,
      did: ita.id.did,
      issuedAt,
      maxAgeMs: 5_000,
      now: () => issuedAt + 4_000,
    })
    assert.equal(inTime.ok, true, inTime.reason)
  })

  it('rejects an answer that is not a challenge response', async () => {
    const challenge = createChallenge(booking.id.did)
    assert.equal((await verifyChallengeResponse(booking.actor, { type: 'other' }, { ...policy, challenge, did: ita.id.did })).reason, REASON.challengeResponse)
  })

  describe('signed task requests', () => {
    const content = [{ kind: 'data', data: { origin: 'Rome', destination: 'Milan' } }]

    /** A fresh server nonce for Booking, and a request signed over it. */
    const signedRequest = async (overrides: Partial<Parameters<typeof signTaskRequest>[2]> = {}, signer: TestActor = booking) => {
      const nonce = itaNonces.issue(booking.id.did)
      const request = await signTaskRequest(signer.actor, signer.id, {
        audience: ita.id.did,
        nonce,
        messageId: 'message-1',
        content,
        ...overrides,
      })
      return { nonce, request }
    }
    const verify = (request: unknown, overrides: Partial<Parameters<typeof verifyTaskRequest>[2]> = {}) =>
      verifyTaskRequest(ita.actor, request, { audience: ita.id.did, nonces: itaNonces, messageId: 'message-1', content, ...overrides })

    it('accepts a request signed by the client over the server nonce, once', async () => {
      const { request } = await signedRequest()
      const result = await verify(request)
      assert.equal(result.ok, true, result.reason)
      assert.equal(result.reason, REASON.requestVerified)
      assert.equal(result.caller, booking.id.did)
      assert.equal((await verify(request)).reason, REASON.nonceReplayed)
    })

    it('rejects a request addressed to another server', async () => {
      const { request } = await signedRequest({ audience: airlineB.id.did })
      assert.equal((await verify(request)).reason, REASON.requestAudience)
    })

    it('rejects a request whose content or message differ from what was signed', async () => {
      const { request } = await signedRequest()
      assert.equal((await verify(request, { content: [{ kind: 'data', data: { origin: 'Rome', destination: 'Paris' } }] })).reason, REASON.requestContent)
      const other = await signedRequest()
      assert.equal((await verify(other.request, { messageId: 'message-2' })).reason, REASON.requestContent)
    })

    it('rejects a nonce the server did not issue to the signer', async () => {
      const unknown = await signTaskRequest(booking.actor, booking.id, { audience: ita.id.did, nonce: 'made-up', messageId: 'message-1', content })
      assert.equal((await verify(unknown)).reason, REASON.nonceUnknown)
      const { request } = await signedRequest({}, stranger)
      assert.equal((await verify(request)).reason, REASON.nonceUnknown)
    })

    it('rejects an expired request', async () => {
      const { request } = await signedRequest({ ttlSeconds: -60 })
      assert.equal((await verify(request)).reason, REASON.requestExpired)
    })

    it('rejects a forged or missing request', async () => {
      const { request } = await signedRequest()
      const [header, payload, signature] = request.request.split('.') as [string, string, string]
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      const forgedPayload = Buffer.from(JSON.stringify({ ...claims, aud: ita.id.did, jti: 'message-1', exp: claims.exp + 3600 })).toString('base64url')
      assert.equal((await verify({ ...request, request: `${header}.${forgedPayload}.${signature}` })).reason, REASON.requestSignature)
      assert.equal((await verify(undefined)).reason, REASON.requestMissing)
      assert.equal((await verify({ type: 'task-request', request: 'a.b.c', salt: request.salt })).reason, REASON.requestSignature)
    })

    it('commits to the content with a salted hash: another salt does not match it', async () => {
      const { request } = await signedRequest()
      assert.equal(jwtPayload(request.request).payloadHash, saltedHash(content, request.salt))
      assert.equal(JSON.stringify(jwtPayload(request.request)).includes('Milan'), false, 'the content is not in the request')
      assert.equal((await verify({ ...request, salt: newSalt() })).reason, REASON.requestContent)
      assert.equal((await verify({ ...request, salt: 'short' })).reason, REASON.requestContent)
      assert.equal((await verify(request)).ok, true)
    })

    it('makes a request of a task a leaf of the log, and refuses it in another context', async () => {
      const taskId = randomTaskId()
      const { request } = await signedRequest({ taskId, seq: 1, step: 'quote' })
      const claims = readRecord(request.request)
      assert.deepEqual([claims?.kind, claims?.taskId, claims?.seq, claims?.step], ['request', taskId, 1, 'quote'])
      assert.equal((await verify(request, { contextId: 'another-context' })).reason, REASON.requestTask)
      const again = await signedRequest({ taskId, seq: 2, step: 'quote' })
      const accepted = await verify(again.request, { contextId: taskId })
      assert.equal(accepted.ok, true, accepted.reason)
      assert.equal(accepted.claims?.seq, 2)
      await assert.rejects(signedRequest({ taskId }), /needs its exchange number/)
    })

    it('refuses another signed record passed off as a request', async () => {
      const taskId = randomTaskId()
      const { request } = await signedRequest({ taskId, seq: 1, step: 'quote' })
      const receipt = await signReceipt(booking.actor, booking.id, request.request)
      assert.equal((await verify({ ...request, request: receipt })).reason, REASON.requestMissing)
    })
  })
})
