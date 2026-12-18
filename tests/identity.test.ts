import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { SigningKey, Wallet } from 'ethers'
import {
  addServiceEndpoint,
  assertDevelopmentChain,
  type ChainSetup,
  controllerAddressOf,
  controllerKey,
  createActor,
  createIdentity,
  ethereumAddressOf,
  ethereumSigner,
  fundAddress,
  HARDHAT_ACCOUNT_0,
  hardhatAccount,
  type IIdentifier,
  isHardhatDevelopmentKey,
  REASON,
  resolveDidDocument,
  resolveDidDocumentAt,
  setupLocalChain,
  signJws,
  verifyJws,
  verifyServiceEndpoint,
} from 'trust-aware-agentic-ai'
import { changeOwner, closeActors, createActors, OFFLINE_NETWORK, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

type Key = IIdentifier['keys'][number]

function identifierWith(keys: Key[], controllerKeyId?: string): IIdentifier {
  return {
    did: 'did:ethr:development:0x02',
    provider: 'did:ethr:development',
    keys,
    services: [],
    ...(controllerKeyId ? { controllerKeyId } : {}),
  }
}

function secp256k1Key(kid: string, signingKey: SigningKey): Key {
  return { kid, kms: 'local', type: 'Secp256k1', publicKeyHex: signingKey.compressedPublicKey.slice(2) }
}

describe('identity helpers', () => {
  const account0 = secp256k1Key('account-0', new SigningKey(HARDHAT_ACCOUNT_0.privateKey))
  const random = secp256k1Key('random', Wallet.createRandom().signingKey)

  it('derives the Ethereum address of the controller key', () => {
    assert.equal(ethereumAddressOf(identifierWith([account0], 'account-0')), HARDHAT_ACCOUNT_0.address)
  })

  it('uses the controller key rather than the first key', () => {
    const identifier = identifierWith([random, account0], 'account-0')
    assert.equal(controllerKey(identifier).kid, 'account-0')
    assert.equal(ethereumAddressOf(identifier), HARDHAT_ACCOUNT_0.address)
  })

  it('refuses identifiers without a secp256k1 controller key', () => {
    assert.throws(() => ethereumAddressOf(identifierWith([{ ...account0, type: 'Ed25519' }], 'account-0')), /secp256k1/)
    assert.throws(() => controllerKey(identifierWith([])), /no keys/)
  })
})

describe("the guard on Hardhat's public keys", () => {
  const data = tempDir('identity-guard')

  after(() => data.cleanup())

  it('recognizes the keys derived from the public mnemonic, and no other', () => {
    assert.equal(isHardhatDevelopmentKey(HARDHAT_ACCOUNT_0.privateKey), true)
    assert.equal(isHardhatDevelopmentKey(hardhatAccount(22).privateKey.toUpperCase().replace('0X', '0x')), true)
    assert.equal(isHardhatDevelopmentKey(Wallet.createRandom().privateKey), false)
    assert.doesNotThrow(() => assertDevelopmentChain(31337))
    assert.throws(() => assertDevelopmentChain(1), /refused on chain 1/)
  })

  it('refuses to import a development key on any chain but the local one, and accepts other keys there', async () => {
    const mainnet = await createActor({ name: 'mainnet', dataDir: data.dir, ethr: { ...OFFLINE_NETWORK, name: 'mainnet', chainId: 1 } })
    try {
      await assert.rejects(createIdentity(mainnet, { privateKey: hardhatAccount(3).privateKey }), /Hardhat's public mnemonic are refused on chain 1/)
      // did:ethr omits the network name on mainnet.
      assert.match((await createIdentity(mainnet, { privateKey: Wallet.createRandom().privateKey })).did, /^did:ethr:0x0[23]/)
    } finally {
      await mainnet.close()
    }
    const local = await createActor({ name: 'local', dataDir: data.dir, ethr: OFFLINE_NETWORK })
    try {
      assert.match((await createIdentity(local, { privateKey: hardhatAccount(3).privateKey })).did, /^did:ethr:development:0x0[23]/)
    } finally {
      await local.close()
    }
  })

  it('refuses to sign transactions with a development key outside the local chain, however the key got there', async () => {
    const development = identifierWith([secp256k1Key('account-5', new SigningKey(hardhatAccount(5).privateKey))], 'account-5')
    const other = identifierWith([secp256k1Key('random', Wallet.createRandom().signingKey)], 'random')
    const mainnet = await createActor({ name: 'mainnet-signer', dataDir: data.dir, ethr: { ...OFFLINE_NETWORK, name: 'mainnet', chainId: 1 } })
    const local = await createActor({ name: 'local-signer', dataDir: data.dir, ethr: OFFLINE_NETWORK })
    try {
      assert.throws(() => ethereumSigner(mainnet, development), /refused on chain 1/)
      assert.doesNotThrow(() => ethereumSigner(mainnet, other))
      assert.doesNotThrow(() => ethereumSigner(local, development))
    } finally {
      await mainnet.close()
      await local.close()
    }
  })
})

describe('Hardhat development accounts', () => {
  it('derives the accounts of the public mnemonic, #0 being the deployer', () => {
    const account0 = hardhatAccount(0)
    assert.equal(account0.address, HARDHAT_ACCOUNT_0.address)
    assert.equal(account0.privateKey, HARDHAT_ACCOUNT_0.privateKey)
    assert.equal(account0.publicKey, new SigningKey(HARDHAT_ACCOUNT_0.privateKey).compressedPublicKey)
    assert.equal(hardhatAccount(1).address, '0x70997970C51812dc3A010C7d01b50e0d17dc79C8')
    assert.notEqual(hardhatAccount(20).address, hardhatAccount(19).address)
  })

  it('refuses invalid indexes', () => {
    for (const index of [-1, 1.5, 2 ** 31]) assert.throws(() => hardhatAccount(index), /invalid account index/)
  })

  it('gives the same did:ethr at every run when its key is imported', async () => {
    const data = tempDir('identity-import')
    const account = hardhatAccount(7)
    try {
      const dids: string[] = []
      for (const name of ['first', 'second']) {
        const actor = await createActor({ name, dataDir: data.dir, ethr: OFFLINE_NETWORK })
        try {
          const identifier = await createIdentity(actor, { alias: name, privateKey: account.privateKey })
          assert.equal(ethereumAddressOf(identifier), account.address)
          dids.push(identifier.did)
        } finally {
          await actor.close()
        }
      }
      assert.deepEqual(dids, [`did:ethr:development:${account.publicKey}`, `did:ethr:development:${account.publicKey}`])
    } finally {
      data.cleanup()
    }
  })

  it('refuses a malformed private key', async () => {
    const data = tempDir('identity-bad-key')
    const actor = await createActor({ name: 'bad', dataDir: data.dir, ethr: OFFLINE_NETWORK })
    try {
      await assert.rejects(createIdentity(actor, { privateKey: '0x1234' }), /0x followed by 64 hex digits/)
    } finally {
      await actor.close()
      data.cleanup()
    }
  })
})

describe('did:ethr on a local chain', { timeout: 120_000 }, () => {
  const data = tempDir('identity')
  const agentCard = { type: 'AgentCard', serviceEndpoint: 'http://localhost:9001/.well-known/agent-card.json' }
  let setup: ChainSetup | undefined
  let ita: TestActor, booking: TestActor, rotating: TestActor

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.identity })
    ;({ ita, booking, rotating } = await createActors(['ita', 'booking', 'rotating'], data.dir, setup.network))
    await fundAddress(setup.deployer, ethereumAddressOf(ita.id))
    await fundAddress(setup.deployer, ethereumAddressOf(rotating.id))
  })

  after(async () => {
    await closeActors({ ita, booking, rotating })
    await setup?.stop()
    data.cleanup()
  })

  it('resolves a new DID without any transaction', async () => {
    const document = await resolveDidDocument(booking.actor, ita.id.did)
    assert.equal(document.id, ita.id.did)
    assert.equal(controllerAddressOf(document), ethereumAddressOf(ita.id))
    assert.deepEqual(document.service ?? [], [])
  })

  it('publishes a service endpoint with a registry transaction', async () => {
    assert.equal((await verifyServiceEndpoint(booking.actor, ita.id.did, agentCard)).reason, REASON.serviceMissing)
    const txHash = await addServiceEndpoint(ita.actor, ita.id.did, { id: `${ita.id.did}#agent-card`, ...agentCard })
    assert.match(txHash, /^0x[0-9a-f]{64}$/)
    const result = await verifyServiceEndpoint(booking.actor, ita.id.did, agentCard)
    assert.equal(result.ok, true, result.reason)
    assert.equal(result.reason, REASON.serviceFound)
  })

  it('only resolves DIDs on the networks it is configured for', async () => {
    const elsewhere = ita.id.did.replace(':development:', ':mainnet:')
    await assert.rejects(resolveDidDocument(booking.actor, elsewhere), /unknownNetwork/)
    assert.equal((await verifyServiceEndpoint(booking.actor, elsewhere, agentCard)).reason, REASON.resolution)
  })

  it('resolves a DID as it was at an earlier block, e.g. before a key rotation', async () => {
    const signedBefore = await signJws(rotating.actor, rotating.id, 'confirmed at €390')
    const blockBefore = await booking.actor.provider.getBlockNumber()
    await changeOwner(rotating.actor, rotating.id, Wallet.createRandom().address)

    const keyId = `${rotating.id.did}#controllerKey`
    const now = await resolveDidDocument(booking.actor, rotating.id.did)
    const then = await resolveDidDocumentAt(booking.actor, rotating.id.did, blockBefore)
    assert.equal(then.id, rotating.id.did)
    assert.equal(now.verificationMethod?.some((vm) => vm.id === keyId), false)
    assert.equal(then.verificationMethod?.some((vm) => vm.id === keyId), true)

    // A signature made before the rotation verifies against the document of that time, not the current one.
    assert.equal((await verifyJws(booking.actor, signedBefore, { document: then })).ok, true)
    assert.equal((await verifyJws(booking.actor, signedBefore, { document: now })).reason, REASON.keyNotInDocument)
  })

  it('refuses invalid blocks and DID URLs for historical resolution', async () => {
    await assert.rejects(resolveDidDocumentAt(booking.actor, ita.id.did, -1), /invalid block number/)
    await assert.rejects(resolveDidDocumentAt(booking.actor, `${ita.id.did}#controllerKey`, 1), /without query or fragment/)
  })
})
