/**
 * The RulingRegistry contract and its client, on a local chain: who may
 * publish and revoke, write-once records, the two indexes, and what the
 * records hold (and do not hold).
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { Contract, hexlify, Interface, keccak256, solidityPackedKeccak256, toUtf8Bytes, Wallet, ZeroHash } from 'ethers'
import { randomBytes } from 'node:crypto'
import {
  type ChainSetup,
  createStatusChecker,
  credentialJwt,
  ethereumAddressOf,
  ethereumSigner,
  fundAddress,
  issueRulingCredential,
  newTaskSalt,
  OVERCHARGE_RULE,
  overchargeV1,
  parseRulingCredential,
  publishRuling,
  type PublishRulingInput,
  randomTaskId,
  readRuling,
  revertReason,
  revokeRuling,
  RULING_CREDENTIAL_TYPE,
  RULING_REGISTRY_ABI,
  type RulingRegistryLocation,
  rulingHashOf,
  rulingRecordMismatches,
  rulingsByAgent,
  rulingsForIssuer,
  setupLocalChain,
  skillHash,
  StatusListIssuer,
  taskCommitment,
  verifyCredential,
} from 'trust-aware-agentic-ai'
import { changeOwner, closeActors, createActors, TEST_PORTS, type TestActor, tempDir } from './helpers.js'

const HOTEL = 'hotel-booking'
const TOUR = 'tour-booking'

/** A JWT-shaped string: its keccak256 is the ruling hash. */
const fakeJwt = () => `eyJhbGciOiJFUzI1NksifQ.${randomBytes(24).toString('base64url')}.${randomBytes(32).toString('base64url')}`

describe('task commitments and ruling hashes', () => {
  it('commit to a task with a salt, as abi.encodePacked(taskId, salt) does', () => {
    const taskId = randomTaskId()
    const salt = newTaskSalt()
    assert.equal(taskCommitment(taskId, salt), solidityPackedKeccak256(['bytes32', 'bytes32'], [taskId, salt]))
    assert.notEqual(taskCommitment(taskId, salt), taskCommitment(taskId, newTaskSalt()), 'a new salt gives a new commitment')
    assert.throws(() => taskCommitment('task-1', salt), /taskId must be/)
  })

  it('name a skill and a ruling credential by keccak256', () => {
    assert.equal(skillHash(HOTEL), keccak256(toUtf8Bytes(HOTEL)))
    const jwt = fakeJwt()
    assert.equal(rulingHashOf(jwt), keccak256(toUtf8Bytes(jwt)))
    assert.throws(() => rulingHashOf('not a jwt'), /compact JWT/)
  })
})

describe('the rule overcharge-v1', () => {
  const eur = (amount: number) => ({ amount, currency: 'EUR' })

  it('finds the agent at fault when it charged more than the price pinned in the approved mandate and in its confirmation', () => {
    const decision = overchargeV1({ charged: eur(520), approved: eur(390), confirmed: eur(390) })
    assert.deepEqual(decision, {
      decided: true,
      agentAtFault: true,
      reason: 'charged €520, more than the €390 pinned in the approved mandate (€390) and in its signed confirmation (€390)',
    })
    assert.equal(OVERCHARGE_RULE, 'overcharge-v1')
  })

  it('compares with the lower of the two prices, in cents', () => {
    const above = (charged: number, approved: number, confirmed: number) => {
      const decision = overchargeV1({ charged: eur(charged), approved: eur(approved), confirmed: eur(confirmed) })
      assert.equal(decision.decided, true)
      return decision.decided && decision.agentAtFault
    }
    assert.equal(above(420, 450, 390), true, 'above what it confirmed, within the mandate')
    assert.equal(above(420, 390, 450), true, 'above the mandate, within what it confirmed')
    assert.equal(above(390, 390, 390), false, 'exactly the price')
    assert.equal(above(300, 390, 390), false)
    assert.equal(above(0.3, 0.1 + 0.2, 0.3), false, 'no floating-point surprise')
    assert.equal(above(390.01, 390, 390), true, 'one cent above')
  })

  it('does not decide on amounts in different currencies or on malformed amounts', () => {
    const mixed = overchargeV1({ charged: { amount: 520, currency: 'GBP' }, approved: eur(390), confirmed: eur(390) })
    assert.deepEqual(mixed, { decided: false, reason: 'the amounts are in different currencies (GBP, EUR, EUR)' })
    const malformed = overchargeV1({ charged: { amount: -1, currency: 'EUR' }, approved: eur(390), confirmed: eur(390) })
    assert.equal(malformed.decided, false)
    assert.match(malformed.reason, /^charged: /)
  })
})

describe('the ruling registry on a local chain', { timeout: 120_000 }, () => {
  const data = tempDir('rulings')
  let setup: ChainSetup | undefined
  let arbiter: TestActor, other: TestActor, rotating: TestActor
  let agent: TestActor, agent2: TestActor, issuer: TestActor, issuer2: TestActor
  let location: RulingRegistryLocation

  /** A record about `agent`, certified by `issuer`, for the hotel skill unless told otherwise. */
  const input = (overrides: Partial<PublishRulingInput> = {}): PublishRulingInput => ({
    agent: agent.id.did,
    issuer: issuer.id.did,
    skill: HOTEL,
    task: taskCommitment(randomTaskId(), newTaskSalt()),
    rulingHash: rulingHashOf(fakeJwt()),
    agentAtFault: true,
    ...overrides,
  })

  before(async () => {
    setup = await setupLocalChain({ port: TEST_PORTS.rulings })
    ;({ arbiter, other, rotating, agent, agent2, issuer, issuer2 } = await createActors(
      ['arbiter', 'other', 'rotating', 'agent', 'agent2', 'issuer', 'issuer2'],
      data.dir,
      setup.network,
    ))
    for (const actor of [arbiter, other, rotating]) await fundAddress(setup.deployer, ethereumAddressOf(actor.id))
    location = { chainId: setup.network.chainId, address: setup.rulingRegistry }
  })

  after(async () => {
    await closeActors({ arbiter, other, rotating, agent, agent2, issuer, issuer2 })
    await setup?.stop()
    data.cleanup()
  })

  it('is bound to the ERC-1056 registry of the chain setup', async () => {
    const contract = new Contract(location.address, RULING_REGISTRY_ABI, arbiter.actor.provider)
    assert.equal(await contract.registry!(), setup!.registry)
  })

  it("publishes a record from the arbiter identity's owner, with its block and time, and not revoked", async () => {
    const taskId = randomTaskId()
    const salt = newTaskSalt()
    const record = input({ task: taskCommitment(taskId, salt) })
    const tx = await publishRuling(arbiter.actor, arbiter.id, location, record)
    assert.equal(tx.arbiter, ethereumAddressOf(arbiter.id))
    assert.ok(tx.gasUsed > 0n)

    const stored = await readRuling(arbiter.actor.provider, location, record.rulingHash)
    const block = await arbiter.actor.provider.getBlock(tx.blockNumber)
    assert.deepEqual(stored, {
      rulingHash: record.rulingHash,
      arbiter: ethereumAddressOf(arbiter.id),
      agent: ethereumAddressOf(agent.id),
      issuer: ethereumAddressOf(issuer.id),
      skill: skillHash(HOTEL),
      task: taskCommitment(taskId, salt),
      agentAtFault: true,
      revoked: false,
      timestamp: block!.timestamp,
      blockNumber: tx.blockNumber,
    })

    const receipt = await arbiter.actor.provider.getTransactionReceipt(tx.txHash)
    const events = receipt!.logs.map((log) => new Interface(RULING_REGISTRY_ABI).parseLog(log)).filter((e) => e !== null)
    assert.deepEqual(events.map((e) => e.name), ['RulingPublished'])
  })

  it('writes nothing personal: no task id, no address but those of the arbiter, the agent and its issuer', async () => {
    const taskId = randomTaskId()
    const record = input({ task: taskCommitment(taskId, newTaskSalt()) })
    const tx = await publishRuling(arbiter.actor, arbiter.id, location, record)
    const calldata = (await arbiter.actor.provider.getTransaction(tx.txHash))!.data.toLowerCase()
    assert.equal(calldata.includes(taskId.slice(2)), false, 'the task id is never written')
    const stored = await readRuling(arbiter.actor.provider, location, record.rulingHash)
    const addresses = [stored!.arbiter, stored!.agent, stored!.issuer]
    assert.deepEqual(addresses, [ethereumAddressOf(arbiter.id), ethereumAddressOf(agent.id), ethereumAddressOf(issuer.id)])
  })

  it('refuses a record from any address but the owner of the arbiter identity', async () => {
    const contract = new Contract(location.address, RULING_REGISTRY_ABI, ethereumSigner(other.actor, other.id))
    const record = input()
    await assert.rejects(
      contract.publish!(ethereumAddressOf(arbiter.id), ethereumAddressOf(agent.id), ethereumAddressOf(issuer.id), skillHash(HOTEL), record.task, record.rulingHash, true),
      (e) => revertReason(e) === 'NotIdentityOwner',
    )
    assert.equal(await readRuling(other.actor.provider, location, record.rulingHash), undefined)
  })

  it('lets the new owner publish after an owner change, and not the old key', async () => {
    const newOwner = Wallet.createRandom().connect(rotating.actor.provider)
    await fundAddress(setup!.deployer, newOwner.address)
    await changeOwner(rotating.actor, rotating.id, newOwner.address)

    const refused = input()
    await assert.rejects(publishRuling(rotating.actor, rotating.id, location, refused), (e) => revertReason(e) === 'NotIdentityOwner')
    assert.equal(await readRuling(rotating.actor.provider, location, refused.rulingHash), undefined)

    const accepted = input()
    const tx = await publishRuling(rotating.actor, rotating.id, location, accepted, { signer: newOwner })
    assert.equal(tx.arbiter, ethereumAddressOf(rotating.id), 'the record is the identity\'s, whoever owns it now')
    assert.equal((await readRuling(rotating.actor.provider, location, accepted.rulingHash))?.arbiter, ethereumAddressOf(rotating.id))

    // The same holds for revocation.
    await assert.rejects(revokeRuling(rotating.actor, rotating.id, location, accepted.rulingHash), (e) => revertReason(e) === 'NotIdentityOwner')
    await revokeRuling(rotating.actor, rotating.id, location, accepted.rulingHash, { signer: newOwner })
    assert.equal((await readRuling(rotating.actor.provider, location, accepted.rulingHash))?.revoked, true)
  })

  it('writes a record once: a second publish with the same ruling hash fails, even with another content', async () => {
    const record = input({ agentAtFault: true })
    await publishRuling(arbiter.actor, arbiter.id, location, record)
    await assert.rejects(
      publishRuling(arbiter.actor, arbiter.id, location, { ...record, agentAtFault: false }),
      (e) => revertReason(e) === 'AlreadyPublished',
    )
    await assert.rejects(
      publishRuling(other.actor, other.id, location, record),
      (e) => revertReason(e) === 'AlreadyPublished',
      'not even another arbiter can reuse the hash',
    )
    assert.equal((await readRuling(arbiter.actor.provider, location, record.rulingHash))?.agentAtFault, true)
  })

  it('refuses the zero hash, which means "no ruling"', async () => {
    await assert.rejects(publishRuling(arbiter.actor, arbiter.id, location, input({ rulingHash: ZeroHash })), (e) => revertReason(e) === 'EmptyRulingHash')
  })

  it('lets only the same arbiter identity revoke a ruling, and sets the flag once', async () => {
    const record = input()
    await publishRuling(arbiter.actor, arbiter.id, location, record)
    await assert.rejects(revokeRuling(other.actor, other.id, location, record.rulingHash), (e) => revertReason(e) === 'NotIdentityOwner')
    assert.equal((await readRuling(arbiter.actor.provider, location, record.rulingHash))?.revoked, false)

    const tx = await revokeRuling(arbiter.actor, arbiter.id, location, record.rulingHash)
    const stored = await readRuling(arbiter.actor.provider, location, record.rulingHash)
    assert.equal(stored?.revoked, true)
    assert.equal(stored?.agentAtFault, true, 'the rest of the record stays as it was')
    const receipt = await arbiter.actor.provider.getTransactionReceipt(tx.txHash)
    const events = receipt!.logs.map((log) => new Interface(RULING_REGISTRY_ABI).parseLog(log)).filter((e) => e !== null)
    assert.deepEqual(events.map((e) => [e.name, ...e.args]), [['RulingRevoked', record.rulingHash, ethereumAddressOf(arbiter.id), ethereumAddressOf(arbiter.id)]])

    await assert.rejects(revokeRuling(arbiter.actor, arbiter.id, location, record.rulingHash), (e) => revertReason(e) === 'AlreadyRevoked')
    await assert.rejects(revokeRuling(arbiter.actor, arbiter.id, location, hexlify(randomBytes(32))), (e) => revertReason(e) === 'UnknownRuling')
  })

  it('indexes every ruling by (agent, skill) and by (issuer, skill), in publication order', async () => {
    // agent2, certified by issuer2: two hotel rulings, one tour ruling, one in its favour.
    const first = input({ agent: agent2.id.did, issuer: issuer2.id.did })
    const second = input({ agent: agent2.id.did, issuer: issuer2.id.did, agentAtFault: false })
    const tour = input({ agent: agent2.id.did, issuer: issuer2.id.did, skill: TOUR })
    // Another agent of issuer2, for hotels.
    const sibling = input({ agent: agent.id.did, issuer: issuer2.id.did })
    for (const record of [first, second, tour, sibling]) await publishRuling(arbiter.actor, arbiter.id, location, record)

    const provider = arbiter.actor.provider
    const hashes = (records: Array<{ rulingHash: string }>) => records.map((r) => r.rulingHash)
    assert.deepEqual(hashes(await rulingsByAgent(provider, location, { agent: agent2.id.did, skill: HOTEL })), [first.rulingHash, second.rulingHash])
    assert.deepEqual(hashes(await rulingsByAgent(provider, location, { agent: agent2.id.did, skill: TOUR })), [tour.rulingHash])
    assert.deepEqual(hashes(await rulingsForIssuer(provider, location, { issuer: issuer2.id.did, skill: HOTEL })), [first.rulingHash, second.rulingHash, sibling.rulingHash])
    assert.deepEqual(hashes(await rulingsForIssuer(provider, location, { issuer: ethereumAddressOf(issuer2.id), skill: TOUR })), [tour.rulingHash], 'an address works as well as a DID')
    assert.deepEqual(await rulingsByAgent(provider, location, { agent: Wallet.createRandom().address, skill: HOTEL }), [])
    // agent's own index holds the records published about it in the earlier tests too, and the sibling's.
    assert.ok(hashes(await rulingsByAgent(provider, location, { agent: agent.id.did, skill: HOTEL })).includes(sibling.rulingHash))
  })

  describe('the ruling credential', () => {
    const evidence = { leaves: ['leaf-request', 'leaf-confirmation'], receipts: ['receipt-of-request', 'bill'], anchorBlock: 21 }

    it('holds what the record holds, plus the rule and the references to the evidence, and nothing about the claimant', async () => {
      const task = taskCommitment(randomTaskId(), newTaskSalt())
      const list = new StatusListIssuer(arbiter.actor, arbiter.id, { chainId: setup!.network.chainId, address: setup!.statusList })
      const credential = await issueRulingCredential(arbiter.actor, {
        arbiter: arbiter.id.did,
        agent: agent.id.did,
        issuer: issuer.id.did,
        skill: HOTEL,
        task,
        agentAtFault: true,
        rule: OVERCHARGE_RULE,
        evidence,
        credentialStatus: list.entry(list.allocateIndex()),
      })
      const jwt = credentialJwt(credential)
      assert.ok([credential.type].flat().includes(RULING_CREDENTIAL_TYPE))
      assert.deepEqual(Object.keys(credential.credentialSubject).sort(), ['agentAtFault', 'evidence', 'id', 'issuer', 'rule', 'skill', 'task'])
      const statusChecker = createStatusChecker({ provider: arbiter.actor.provider, chainId: setup!.network.chainId })
      const verified = await verifyCredential(other.actor, jwt, { statusChecker })
      assert.equal(verified.ok, true, verified.reason)

      const parsed = parseRulingCredential(jwt)
      assert.ok(parsed.ok)
      const { issuedAt, ...ruling } = parsed.ruling
      assert.ok(issuedAt > 0)
      assert.deepEqual(ruling, { jwt, arbiter: arbiter.id.did, agent: agent.id.did, issuer: issuer.id.did, skill: HOTEL, task, agentAtFault: true, rule: OVERCHARGE_RULE, evidence })

      // Its record: the same fields, and the hash of the credential.
      const rulingHash = rulingHashOf(jwt)
      await publishRuling(arbiter.actor, arbiter.id, location, { agent: agent.id.did, issuer: issuer.id.did, skill: HOTEL, task, rulingHash, agentAtFault: true })
      const record = (await readRuling(arbiter.actor.provider, location, rulingHash))!
      assert.deepEqual(rulingRecordMismatches(parsed.ruling, record), [])
      assert.deepEqual(rulingRecordMismatches(parsed.ruling, { ...record, agentAtFault: false, skill: skillHash(TOUR), issuer: ethereumAddressOf(issuer2.id) }), ['issuer', 'skill', 'agentAtFault'])
      assert.deepEqual(rulingRecordMismatches(parsed.ruling, { ...record, rulingHash: rulingHashOf(fakeJwt()), arbiter: ethereumAddressOf(other.id) }), ['rulingHash', 'arbiter'])
    })

    it('is issued only well formed, and read only from a ruling', async () => {
      const base = { arbiter: arbiter.id.did, agent: agent.id.did, issuer: issuer.id.did, skill: HOTEL, task: taskCommitment(randomTaskId(), newTaskSalt()), agentAtFault: true, rule: OVERCHARGE_RULE, evidence }
      await assert.rejects(issueRulingCredential(arbiter.actor, { ...base, task: randomTaskId().slice(0, 10) }), /the task must be a 32-byte commitment/)
      await assert.rejects(issueRulingCredential(arbiter.actor, { ...base, evidence: { ...evidence, leaves: [] } }), /must reference leaves/)
      await assert.rejects(issueRulingCredential(arbiter.actor, { ...base, agent: 'the hotel' }), /the agent must be a DID/)
      assert.deepEqual(parseRulingCredential('not a jwt'), { ok: false, reason: 'not a credential' })
    })
  })
})
