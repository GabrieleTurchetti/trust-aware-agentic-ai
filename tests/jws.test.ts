import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { Wallet } from 'ethers'
import {
  canonicalJson,
  type ChainSetup,
  digestJson,
  ethereumAddressOf,
  findVerificationMethod,
  fundAddress,
  REASON,
  resolveDidDocument,
  setupLocalChain,
  signingKeyId,
  signJws,
  verifyJws,
} from 'trust-aware-agentic-ai'
import { changeOwner, closeActors, createActors, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

describe('canonical JSON', () => {
  it('serializes objects with sorted keys and no whitespace (RFC 8785)', () => {
    assert.equal(canonicalJson({ b: [3, { y: 1, x: 'é' }], a: 1.5e3, c: null }), '{"a":1500,"b":[3,{"x":"é","y":1}],"c":null}')
  })

  it('gives the same digest whatever the order of the keys', () => {
    assert.equal(digestJson({ a: 1, b: { c: 2, d: 3 } }), digestJson({ b: { d: 3, c: 2 }, a: 1 }))
    assert.notEqual(digestJson({ a: 1 }), digestJson({ a: 2 }))
  })

  it('refuses values that are not JSON', () => {
    assert.throws(() => canonicalJson(undefined), /cannot be serialized/)
  })
})

describe('JWS with did:ethr keys', { timeout: 120_000 }, () => {
  const data = tempDir('jws')
  let setup: ChainSetup | undefined
  let ita: TestActor, booking: TestActor, rotating: TestActor

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.jws })
    ;({ ita, booking, rotating } = await createActors(['ita', 'booking', 'rotating'], data.dir, setup.network))
    await fundAddress(setup.deployer, ethereumAddressOf(rotating.id))
  })

  after(async () => {
    await closeActors({ ita, booking, rotating })
    await setup?.stop()
    data.cleanup()
  })

  it('signs with the key the DID document lists as #controllerKey', async () => {
    const document = await resolveDidDocument(booking.actor, ita.id.did)
    const kid = signingKeyId(ita.id)
    assert.equal(kid, `${ita.id.did}#controllerKey`)
    assert.ok(findVerificationMethod(document, kid, 'assertionMethod'))
    assert.ok(findVerificationMethod(document, kid, 'authentication'))
    assert.equal(findVerificationMethod(document, `${ita.id.did}#nothing`), undefined)
  })

  it('verifies a compact JWS and returns its signer and payload', async () => {
    const jws = await signJws(ita.actor, ita.id, '{"hello":"world"}', { header: { typ: 'JWT' } })
    const result = await verifyJws(booking.actor, jws)
    assert.equal(result.ok, true, result.reason)
    assert.equal(result.reason, REASON.signatureValid)
    assert.equal(result.signer, ita.id.did)
    assert.equal(result.header?.kid, `${ita.id.did}#controllerKey`)
    assert.equal(result.header?.typ, 'JWT')
    assert.equal(result.payload?.toString('utf8'), '{"hello":"world"}')
  })

  it('verifies a detached JWS against the payload supplied by the verifier', async () => {
    const jws = await signJws(ita.actor, ita.id, 'the payload', { detached: true })
    assert.match(jws, /^[\w-]+\.\.[\w-]+$/)
    assert.equal((await verifyJws(booking.actor, jws, { payload: 'the payload' })).ok, true)
    assert.equal((await verifyJws(booking.actor, jws, { payload: 'another payload' })).reason, REASON.signatureInvalid)
    assert.equal((await verifyJws(booking.actor, jws)).reason, REASON.signatureMalformed)
  })

  it('rejects a JWS from another signer than expected', async () => {
    const jws = await signJws(ita.actor, ita.id, 'x')
    assert.equal((await verifyJws(booking.actor, jws, { signer: booking.id.did })).reason, REASON.signerMismatch)
  })

  it('rejects a signature that does not match the key named in kid', async () => {
    const jws = await signJws(ita.actor, ita.id, 'x')
    const [, payload, signature] = jws.split('.')
    const header = Buffer.from(JSON.stringify({ alg: 'ES256K', kid: signingKeyId(booking.id) })).toString('base64url')
    assert.equal((await verifyJws(booking.actor, `${header}.${payload}.${signature}`)).reason, REASON.signatureInvalid)
  })

  it('rejects malformed input and DIDs it cannot resolve', async () => {
    assert.equal((await verifyJws(booking.actor, 'not a jws')).reason, REASON.signatureMalformed)
    const jws = await signJws(ita.actor, ita.id, 'x')
    const [, payload, signature] = jws.split('.')
    const elsewhere = signingKeyId(ita.id).replace(':development:', ':mainnet:')
    const header = Buffer.from(JSON.stringify({ alg: 'ES256K', kid: elsewhere })).toString('base64url')
    assert.equal((await verifyJws(booking.actor, `${header}.${payload}.${signature}`)).reason, REASON.resolution)
    const es256 = Buffer.from(JSON.stringify({ alg: 'ES256', kid: signingKeyId(ita.id) })).toString('base64url')
    assert.equal((await verifyJws(booking.actor, `${es256}.${payload}.${signature}`)).reason, REASON.signatureMalformed)
  })

  it('rejects a signature made with a key the DID no longer lists', async () => {
    const jws = await signJws(rotating.actor, rotating.id, 'signed before the rotation')
    assert.equal((await verifyJws(booking.actor, jws)).ok, true)
    await changeOwner(rotating.actor, rotating.id, Wallet.createRandom().address)
    const result = await verifyJws(booking.actor, jws)
    assert.equal(result.reason, REASON.keyNotInDocument)
    assert.equal(result.details?.kid, `${rotating.id.did}#controllerKey`)
  })
})
